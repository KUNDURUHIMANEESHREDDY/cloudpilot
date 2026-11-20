import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TaskWorker } from "../dist/packages/orchestrator/src/worker.js";
import { ProviderRouter, ProviderNotConfiguredError } from "../dist/packages/providers/src/router.js";

const TASK = {
  id: "11111111-1111-4111-8111-111111111111",
  owner_id: "22222222-2222-4222-8222-222222222222",
  title: "Ship the change",
  objective: "Ship the change without paid fallback",
  department: "orchestration",
  status: "running",
  risk: "low",
  attempt: 1,
  max_attempts: 3,
  idempotency_key: "task-pause-1",
  created_at: new Date(),
  lease_owner: "worker-1",
  lease_until: new Date(Date.now() + 60_000)
};

/** Fake store that records the terminal transition and stops the worker loop. */
function harness(thrown) {
  const calls = [];
  const controller = new AbortController();
  let claimed = false;
  const store = {
    async claimNext() {
      if (claimed) return null;
      claimed = true;
      return TASK;
    },
    async renewLease() { return true; },
    async finish() { calls.push({ method: "finish" }); controller.abort(); },
    async awaitApproval() { calls.push({ method: "awaitApproval" }); controller.abort(); },
    async fail(taskId, workerId, error, retryDelaySeconds) {
      calls.push({ method: "fail", taskId, workerId, error, retryDelaySeconds });
      controller.abort();
    },
    async pause(taskId, workerId, error) {
      calls.push({ method: "pause", taskId, workerId, error });
      controller.abort();
    }
  };
  const executor = {
    supportedDepartments: ["orchestration"],
    async execute() { throw thrown; }
  };
  const worker = new TaskWorker(store, executor, { workerId: "worker-1", idlePollMs: 100 });
  return { calls, controller, worker };
}

test("a missing provider pauses the task instead of retrying it to failure", async () => {
  const { calls, controller, worker } = harness(new ProviderNotConfiguredError());
  await worker.run(controller.signal);
  assert.deepEqual(calls.map((call) => call.method), ["pause"], "task is paused once and nothing else");
  assert.equal(calls[0].taskId, TASK.id);
  assert.equal(calls[0].workerId, "worker-1");
  assert.equal(calls[0].error.name, "ProviderNotConfiguredError");
  assert.equal(calls.some((call) => call.method === "fail"), false, "no retry or terminal failure");
});

test("a provider that is missing inside aggregated step failures also pauses", async () => {
  const aggregated = new AggregateError(
    [new Error("step one failed"), new ProviderNotConfiguredError()],
    "One or more agent steps failed; dependent steps were not started"
  );
  const { calls, controller, worker } = harness(aggregated);
  await worker.run(controller.signal);
  assert.deepEqual(calls.map((call) => call.method), ["pause"]);
});

test("unrelated executor errors still retry within the attempt budget", async () => {
  const { calls, controller, worker } = harness(new Error("tool output exceeds the limit"));
  await worker.run(controller.signal);
  assert.deepEqual(calls.map((call) => call.method), ["fail"]);
  assert.equal(calls[0].retryDelaySeconds, 30);
});

test("the router reports a missing provider as a configuration state, not a transient failure", async () => {
  const router = new ProviderRouter([]);
  await assert.rejects(
    () => router.complete({ input: "hello", maxOutputTokens: 16 }),
    (error) => error instanceof ProviderNotConfiguredError && error.code === "provider_not_configured"
  );
});

test("migration 0006 allows the paused status on the tasks table", () => {
  const sql = readFileSync(new URL("../infra/migrations/0006_task_paused_status.sql", import.meta.url), "utf8");
  assert.match(sql, /tasks_status_check/);
  assert.match(sql, /'paused'/);
  assert.match(sql, /'queued','running','waiting_approval','paused','succeeded','failed','cancelled'/);
});
