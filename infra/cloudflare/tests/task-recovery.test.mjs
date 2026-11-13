import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recoverAwaitingProviderTasks } from "../src/task-recovery.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");
const OWNER = "8593447241";
const OTHER_OWNER = "other-owner";

function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrations = readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  for (const migration of migrations) {
    sqlite.exec(readFileSync(resolve(migrationsDir, migration), "utf8"));
  }

  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let values = [];
      const wrapped = {
        bind(...nextValues) {
          values = nextValues;
          return wrapped;
        },
        async run() {
          const result = statement.run(...values);
          return { success: true, meta: { changes: Number(result.changes) } };
        },
        async first() {
          return statement.get(...values) ?? null;
        },
        async all() {
          return { results: statement.all(...values) };
        },
        _statement: statement,
        _values: () => values,
      };
      return wrapped;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((item) => {
          const result = item._statement.run(...item._values());
          return { success: true, meta: { changes: Number(result.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  return { DB, sqlite, close: () => sqlite.close() };
}

test("production recovery moves legacy provider-held tasks to owner review idempotently without dispatch", async () => {
  const { DB, sqlite, close } = createD1();
  const now = "2026-11-13T12:30:00.000Z";
  try {
    sqlite.prepare(`
      INSERT INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'awaiting_provider',?,?)
    `).run(
      "tg-469393557", "telegram", "469393557", OWNER,
      "Build a simple task scheduler", "2026-11-09T06:24:29.785Z", "2026-11-09T06:24:29.785Z"
    );
    sqlite.prepare(`
      INSERT INTO task_runs (id,task_id,state,attempt_count,max_attempts,created_at,updated_at)
      VALUES (?,?, 'awaiting_provider',0,3,?,?)
    `).run(
      "run-tg-469393557", "tg-469393557",
      "2026-11-09T06:24:29.785Z", "2026-11-09T06:24:29.785Z"
    );
    sqlite.prepare(`
      INSERT INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'awaiting_provider',?,?)
    `).run(
      "innov-task-1794410134599", "telegram", "innovation:candidate:2026-11-11", OWNER,
      "Edge Autonomous Heartbeat & State Verification Telemetry: Implement D1-backed heartbeat summaries and SHA-256 state digests.",
      "2026-11-11T15:15:29.175Z", "2026-11-11T15:15:29.175Z"
    );
    sqlite.prepare("INSERT INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)")
      .run("innov-task-1794410134599", "task.innovation_proposed", "{\"score\":92}", "2026-11-11T15:15:29.175Z");
    sqlite.prepare(`
      INSERT INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'awaiting_provider',?,?)
    `).run(
      "tg-other-owner", "telegram", "1001", OTHER_OWNER,
      "Do not recover another owner's task", "2026-11-12T00:00:00.000Z", "2026-11-12T00:00:00.000Z"
    );

    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("Recovery must never call external providers");
    };
    try {
      const first = await recoverAwaitingProviderTasks(DB, OWNER, now, 10);
      assert.equal(first.recovered, 2);
      assert.deepEqual(new Set(first.taskIds), new Set([
        "tg-469393557",
        "innov-task-1794410134599",
      ]));

      const tasks = sqlite.prepare("SELECT id,status FROM tasks WHERE owner_id=? ORDER BY id").all(OWNER);
      assert.deepEqual(tasks.map((row) => ({ id: row.id, status: row.status })), [
        { id: "innov-task-1794410134599", status: "waiting_approval" },
        { id: "tg-469393557", status: "waiting_approval" },
      ]);

      const approvals = sqlite.prepare("SELECT task_id,owner_id,status,expires_at FROM task_approvals ORDER BY task_id").all();
      assert.equal(approvals.length, 2);
      for (const approval of approvals) {
        assert.equal(approval.owner_id, OWNER);
        assert.equal(approval.status, "pending");
        assert.equal(approval.expires_at, "2026-11-14T12:30:00.000Z");
      }

      const runs = sqlite.prepare("SELECT task_id,state,attempt_count FROM task_runs ORDER BY task_id").all();
      assert.deepEqual(runs.map((row) => ({
        task_id: row.task_id, state: row.state, attempt_count: row.attempt_count,
      })), [
        { task_id: "innov-task-1794410134599", state: "waiting_approval", attempt_count: 0 },
        { task_id: "tg-469393557", state: "waiting_approval", attempt_count: 0 },
      ]);

      const plans = sqlite.prepare("SELECT task_id,provider,model,status,plan_json FROM execution_plans ORDER BY task_id").all();
      assert.equal(plans.length, 2);
      for (const planRow of plans) {
        assert.equal(planRow.provider, "disabled");
        assert.equal(planRow.model, "none");
        assert.equal(planRow.status, "draft");
        const plan = JSON.parse(planRow.plan_json);
        assert.equal(plan.execution.enabled, false);
        assert.equal(plan.recovery.execution_attempted, false);
        assert.equal(plan.steps.length, 1);
        assert.equal(plan.steps[0].tool, "none");
      }

      const jobs = sqlite.prepare("SELECT task_id,status,attempt_count,last_error FROM orchestrator_jobs ORDER BY task_id").all();
      assert.equal(jobs.length, 2);
      for (const job of jobs) {
        assert.equal(job.status, "blocked");
        assert.equal(job.attempt_count, 0);
        assert.match(job.last_error, /owner review/i);
      }

      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM task_events WHERE event_type='task.recovered_for_owner_review'").get().count, 2);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM orchestrator_events WHERE event_type='orchestrator.recovered_for_owner_review'").get().count, 2);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM task_run_events WHERE event_type='run.waiting_approval'").get().count, 2);

      const second = await recoverAwaitingProviderTasks(DB, OWNER, now, 10);
      assert.equal(second.recovered, 0);
      assert.deepEqual(second.taskIds, []);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM task_approvals").get().count, 2);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM execution_plans").get().count, 2);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM orchestrator_jobs").get().count, 2);
      assert.equal(sqlite.prepare("SELECT status FROM tasks WHERE id='tg-other-owner'").get().status, "awaiting_provider");
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    close();
  }
});

test("recovery fails closed when owner identity or D1 batch support is missing", async () => {
  assert.deepEqual(
    await recoverAwaitingProviderTasks({ prepare() {}, batch() {} }, "", "2026-11-13T12:30:00.000Z"),
    { recovered: 0, reason: "recovery_store_or_owner_unavailable" }
  );
  assert.deepEqual(
    await recoverAwaitingProviderTasks({ prepare() {} }, OWNER, "2026-11-13T12:30:00.000Z"),
    { recovered: 0, reason: "recovery_store_or_owner_unavailable" }
  );
});
