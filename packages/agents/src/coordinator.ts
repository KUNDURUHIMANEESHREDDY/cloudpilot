import type { ExecutionPlan, PlannedStep } from "./planner.js";
import { getAgentDefinition } from "./registry.js";
import { ApprovalRequiredError } from "../../security/src/tool-gateway.js";

export interface AgentExecutionContext {
  taskId: string;
  ownerId: string;
  step: PlannedStep;
  dependencyResults: Readonly<Record<string, unknown>>;
  signal: AbortSignal;
}
export type StepCompletionHandler = (stepId: string, result: unknown, agentId: string) => Promise<void>;
export interface AgentExecutor {
  readonly agentId: string;
  execute(context: AgentExecutionContext): Promise<unknown>;
}
class Semaphore {
  #active = 0;
  readonly #limit: number;
  readonly #waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (error: Error) => void;
    signal: AbortSignal;
    abort: () => void;
  }> = [];
  constructor(limit: number) { this.#limit = limit; }

  async #acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
    if (this.#active < this.#limit) {
      this.#active += 1;
      return this.#releaseFactory();
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve, reject, signal,
        abort: () => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          reject(signal.reason instanceof Error ? signal.reason : new Error("Execution cancelled"));
        }
      };
      this.#waiters.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
    });
  }

  #releaseFactory(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next) {
        next.signal.removeEventListener("abort", next.abort);
        next.resolve(this.#releaseFactory());
      } else {
        this.#active -= 1;
      }
    };
  }

  async run<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const release = await this.#acquire(signal);
    try {
      if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
      return await operation();
    } finally { release(); }
  }
}

export class AgentCoordinator {
  readonly #executors: ReadonlyMap<string, AgentExecutor>;
  readonly #semaphores: Map<string, Semaphore>;
  readonly #global: Semaphore;
  constructor(executors: readonly AgentExecutor[], globalConcurrency = 6) {
    if (!Number.isInteger(globalConcurrency) || globalConcurrency < 1 || globalConcurrency > 24) throw new Error("globalConcurrency must be between 1 and 24");
    this.#executors = new Map(executors.map((executor) => [executor.agentId, executor]));
    if (this.#executors.size !== executors.length) throw new Error("Duplicate agent executor registration");
    this.#semaphores = new Map();
    this.#global = new Semaphore(globalConcurrency);
  }

  async execute(plan: ExecutionPlan, signal: AbortSignal, ownerId: string, completedResults: Readonly<Record<string, unknown>> = {}, onStepCompleted?: StepCompletionHandler): Promise<Readonly<Record<string, unknown>>> {
    for (const step of plan.steps) {
      const agent = getAgentDefinition(step.agentId);
      if (!agent || !this.#executors.has(step.agentId)) throw new Error("No real executor is registered for agent " + step.agentId);
      if (step.capabilities.some((capability) => !agent.capabilities.includes(capability))) throw new Error("Plan exceeds agent capability grant");
      if (!this.#semaphores.has(agent.id)) this.#semaphores.set(agent.id, new Semaphore(agent.maxConcurrentTasks));
    }
    const planIds = new Set(plan.steps.map((step) => step.id));
    for (const id of Object.keys(completedResults)) if (!planIds.has(id)) throw new Error("Persisted step result does not belong to this execution plan");
    const pending = new Map(plan.steps.filter((step) => !(step.id in completedResults)).map((step) => [step.id, step]));
    const results = new Map<string, unknown>(Object.entries(completedResults));
    while (pending.size > 0) {
      if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
      const ready = [...pending.values()].filter((step) => step.dependsOn.every((id) => results.has(id)));
      if (ready.length === 0) throw new Error("Execution plan is blocked by a dependency cycle or missing result");
      const outcomes = await Promise.allSettled(ready.map(async (step) => {
        const executor = this.#executors.get(step.agentId);
        const semaphore = this.#semaphores.get(step.agentId);
        if (!executor || !semaphore) throw new Error("Agent executor unavailable: " + step.agentId);
        const dependencyResults = Object.fromEntries(step.dependsOn.map((id) => [id, results.get(id)]));
        return semaphore.run(
          () => this.#global.run(() => executor.execute({ taskId: plan.taskId, ownerId, step, dependencyResults, signal }), signal),
          signal
        );
      }));
      const failures: Error[] = [];
      for (let index = 0; index < outcomes.length; index += 1) {
        const outcome = outcomes[index];
        const step = ready[index];
        if (!step || !outcome) continue;
        if (outcome.status === "fulfilled") {
          try {
            await onStepCompleted?.(step.id, outcome.value, step.agentId);
            results.set(step.id, outcome.value);
            pending.delete(step.id);
          } catch (error) {
            failures.push(error instanceof Error ? error : new Error(String(error)));
          }
        } else {
          failures.push(outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason)));
        }
      }
      if (failures.length > 0) {
        const approvalRequired = failures.find((failure): failure is ApprovalRequiredError => failure instanceof ApprovalRequiredError);
        if (approvalRequired) throw approvalRequired;
        throw new AggregateError(failures, "One or more agent steps failed; dependent steps were not started");
      }
    }
    return Object.freeze(Object.fromEntries(results));
  }
}
