import type { ClaimedTask, PostgresTaskStore } from "../../storage/src/postgres.js";

export interface TaskExecutor {
  execute(task: ClaimedTask, signal: AbortSignal): Promise<unknown>;
}
export interface WorkerOptions {
  workerId: string;
  leaseSeconds?: number;
  idlePollMs?: number;
  retryDelaySeconds?: number;
}

export class TaskWorker {
  readonly #store: PostgresTaskStore;
  readonly #executor: TaskExecutor;
  readonly #options: Required<WorkerOptions>;

  constructor(store: PostgresTaskStore, executor: TaskExecutor, options: WorkerOptions) {
    if (!options.workerId.trim()) throw new Error("workerId is required");
    this.#store = store;
    this.#executor = executor;
    this.#options = {
      workerId: options.workerId,
      leaseSeconds: options.leaseSeconds ?? 60,
      idlePollMs: options.idlePollMs ?? 1500,
      retryDelaySeconds: options.retryDelaySeconds ?? 30
    };
    if (!Number.isInteger(this.#options.idlePollMs) || this.#options.idlePollMs < 100 || this.#options.idlePollMs > 60000) {
      throw new Error("idlePollMs must be between 100 and 60000");
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const task = await this.#store.claimNext(this.#options.workerId, this.#options.leaseSeconds);
      if (!task) {
        await this.#delay(this.#options.idlePollMs, signal);
        continue;
      }
      try {
        const result = await this.#executor.execute(task, signal);
        if (!signal.aborted) await this.#store.finish(task.id, this.#options.workerId, result);
      } catch (error) {
        try {
          await this.#store.fail(task.id, this.#options.workerId, this.#serializeError(error), this.#options.retryDelaySeconds);
        } catch (leaseError) {
          process.stderr.write(JSON.stringify({ event: "worker_task_recovery_error", taskId: task.id, error: this.#serializeError(leaseError) }) + "\n");
        }
      }
    }
  }

  #serializeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) return { name: error.name, message: error.message };
    return { name: "UnknownError", message: String(error) };
  }

  async #delay(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void { signal.removeEventListener("abort", abort); resolve(); }
      function abort(): void { clearTimeout(timer); done(); }
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}
