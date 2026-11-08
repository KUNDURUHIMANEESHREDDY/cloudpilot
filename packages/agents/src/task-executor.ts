import type { ProviderRouter } from "../../providers/src/router.js";
import type { ClaimedTask, PostgresTaskStore } from "../../storage/src/postgres.js";
import type { TaskDepartment } from "../../contracts/src/index.js";
import type { TaskExecutor } from "../../orchestrator/src/worker.js";
import { AgentCoordinator, type AgentExecutor } from "./coordinator.js";
import { getAgentDefinition } from "./registry.js";
import { AgentPlanner, validatePlan, type ExecutionPlan } from "./planner.js";

export class PlannedTaskExecutor implements TaskExecutor {
  readonly supportedDepartments: readonly TaskDepartment[];
  readonly #store: PostgresTaskStore;
  readonly #planner: AgentPlanner;
  readonly #coordinator: AgentCoordinator;

  constructor(input: {
    store: PostgresTaskStore;
    providers: ProviderRouter;
    executors: readonly AgentExecutor[];
    model?: string;
    globalConcurrency?: number;
  }) {
    this.#store = input.store;
    this.supportedDepartments = [...new Set(input.executors.map((executor) => {
      const definition = getAgentDefinition(executor.agentId);
      if (!definition) throw new Error("Executor has no registered agent definition");
      return definition.department;
    }))];
    this.#planner = new AgentPlanner(input.providers, input.model ?? "provider-default", input.executors.map((executor) => executor.agentId));
    this.#coordinator = new AgentCoordinator(input.executors, input.globalConcurrency ?? 6);
  }

  async execute(task: ClaimedTask, signal: AbortSignal): Promise<unknown> {
    const events = await this.#store.events(task.owner_id, task.id);
    const planEvent = [...events].reverse().find((event) => event.event_type === "task.plan_created");
    let plan: ExecutionPlan;
    if (planEvent) {
      const payload = planEvent.payload as { plan?: unknown };
      const stored = payload.plan as Partial<ExecutionPlan> | undefined;
      if (!stored || stored.taskId !== task.id || typeof stored.provider !== "string" || typeof stored.model !== "string") {
        throw new Error("Persisted task plan is invalid; refusing to re-plan implicitly");
      }
      plan = validatePlan(task.id, { version: stored.version, steps: stored.steps }, stored.provider, stored.model, task.risk, task.department);
    } else {
      plan = await this.#planner.plan({ id: task.id, title: task.title, objective: task.objective, department: task.department, risk: task.risk });
      await this.#store.appendEvent(task.owner_id, task.id, "task.plan_created", { plan }, "system");
    }

    const completedResults: Record<string, unknown> = {};
    for (const event of events) {
      if (event.event_type !== "task.step_completed") continue;
      const payload = event.payload as { stepId?: unknown; result?: unknown };
      if (typeof payload.stepId === "string") completedResults[payload.stepId] = payload.result;
    }
    const results = await this.#coordinator.execute(plan,signal,task.owner_id,completedResults,{
      onStarted:(stepId,agentId,executionId) => this.#store.appendEvent(task.owner_id,task.id,"task.step_started",{ stepId,executionId },agentId),
      onCompleted:(stepId,result,agentId,executionId) => this.#store.appendEvent(task.owner_id,task.id,"task.step_completed",{ stepId,executionId,result },agentId),
      onFailed:(stepId,agentId,executionId,errorType) => this.#store.appendEvent(task.owner_id,task.id,"task.step_failed",{ stepId,executionId,errorType },agentId),
      onWaitingApproval:(stepId,agentId,executionId) => this.#store.appendEvent(task.owner_id,task.id,"task.step_waiting_approval",{ stepId,executionId },agentId)
    });
    return { plan, results };
  }
}
