import { PostgresTaskStore } from "../../../packages/storage/src/postgres.js";
import { DurableScheduler } from "../../../packages/scheduler/src/durable-scheduler.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerId = process.env.CLOUDPILOT_OWNER_ID;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
if (!ownerId) throw new Error("CLOUDPILOT_OWNER_ID is required");

const store = new PostgresTaskStore(databaseUrl);
const scheduler = new DurableScheduler({ connectionString: databaseUrl, taskStore: store, ownerId });
const controller = new AbortController();
process.on("SIGINT", () => controller.abort(new Error("SIGINT")));
process.on("SIGTERM", () => controller.abort(new Error("SIGTERM")));

try {
  process.stdout.write(JSON.stringify({ event: "scheduler_started", ownerId }) + "\n");
  await scheduler.run(controller.signal);
} catch (error) {
  process.stderr.write(JSON.stringify({ event: "scheduler_failed", message: error instanceof Error ? error.message : "unknown" }) + "\n");
  process.exitCode = 1;
} finally {
  await Promise.allSettled([scheduler.close(),store.close()]);
}
