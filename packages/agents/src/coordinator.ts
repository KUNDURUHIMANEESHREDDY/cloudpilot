import type { ExecutionPlan, PlannedStep } from "./planner.js";
import { getAgentDefinition } from "./registry.js";

export interface AgentExecutionContext {
  taskId: string;
  step: PlannedStep;
  dependencyResults: Readonly<Record<string, unknown>>;
  signal: AbortSignal;
}
export interface AgentExecutor {
  readonly agentId: string;
  execute(context: AgentExecutionContext): Promise<unknown>;
}
class Semaphore {
  #active = 0;
  readonly #limit: number;
  readonly #waiters: Array<() => void> = [];
  constructor(limit: number) { this.#limit = limit; }
  async run<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
    if (this.#active >= this.#limit) await new Promise<void>((resolve) => this.#waiters.push(resolve));
    if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
    this.#active += 1;
    try { return await operation(); }
    finally {
      this.#active -= 1;
      this.#waiters.shift()?.();
    }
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

  async execute(plan: ExecutionPlan, signal: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
    for (const step of plan.steps) {
      const agent = getAgentDefinition(step.agentId);
      if (!agent || !this.#executors.has(step.agentId)) throw new Error("No real executor is registered for agent " + step.agentId);
      if (step.capabilities.some((capability) => !agent.capabilities.includes(capability))) throw new Error("Plan exceeds agent capability grant");
      if (!this.#semaphores.has(agent.id)) this.#semaphores.set(agent.id, new Semaphore(agent.maxConcurrentTasks));
    }
    const pending = new Map(plan.steps.map((step) => [step.id, step]));
    const results = new Map<string, unknown>();
    while (pending.size > 0) {
      if (signal.aborted) throw signal.reason ?? new Error("Execution cancelled");
      const ready = [...pending.values()].filter((step) => step.dependsOn.every((id) => results.has(id)));
      if (ready.length === 0) throw new Error("Execution plan is blocked by a dependency cycle or missing result");
      const outcomes = await Promise.allSettled(ready.map(async (step) => {
        const executor = this.#executors.get(step.agentId);
        const semaphore = this.#semaphores.get(step.agentId);
        if (!executor || !semaphore) throw new Error("Agent executor unavailable: " + step.agentId);
        const dependencyResults = Object.fromEntries(step.dependsOn.map((id) => [id, results.get(id)]));
        return this.#global.run(
          () => semaphore.run(() => executor.execute({ taskId: plan.taskId, step, dependencyResults, signal }), signal),
          signal
        );
      }));
      const failures: Error[] = [];
      outcomes.forEach((outcome, index) => {
        const step = ready[index];
        if (!step) return;
        if (outcome.status === "fulfilled") {
          results.set(step.id, outcome.value);
          pending.delete(step.id);
        } else {
          failures.push(outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason)));
        }
      });
      if (failures.length > 0) throw new AggregateError(failures, "One or more agent steps failed; dependent steps were not started");
    }
    return Object.freeze(Object.fromEntries(results));
  }
}
