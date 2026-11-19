import test from "node:test";
import assert from "node:assert/strict";
import { CodingWorkspace } from "../src/coding-workspace.mjs";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, value); },
  };
}

function makeContext(container, storage, exports = {}) {
  return {
    container,
    storage,
    exports,
    blockConcurrencyWhile(callback) { return callback(); },
  };
}

test("container startup restores the task snapshot and keeps Internet disabled", async () => {
  const snapshot = { id: "snapshot-123", size: 4096 };
  const storage = memoryStorage({
    coding_workspace_snapshot: snapshot,
    coding_workspace_metadata: { taskId: "task-1", repository: "owner/repo" },
  });
  let startOptions;
  let outboundGateway;
  const container = {
    running: false,
    images: { coding: "cloudpilot-coding-image" },
    async interceptOutboundHttps(host, gateway) {
      outboundGateway = { host, gateway };
    },
    start(options) {
      startOptions = options;
      this.running = true;
    },
    async setInactivityTimeout(milliseconds) {
      this.inactivityTimeout = milliseconds;
    },
  };
  const ctx = makeContext(container, storage, {
    GitHubGateway({ props }) { return { props }; },
  });
  const workspace = new CodingWorkspace(ctx, {});
  await workspace.ensureContainer("owner/repo", "task-1");

  assert.equal(outboundGateway.host, "github.com");
  assert.deepEqual(outboundGateway.gateway, { props: { repository: "owner/repo", sessionId: "task-1" } });
  assert.equal(startOptions.image, "cloudpilot-coding-image");
  assert.equal(startOptions.instance, "standard-1");
  assert.equal(startOptions.enableInternet, false);
  assert.deepEqual(startOptions.containerSnapshot, snapshot);
  assert.equal(container.inactivityTimeout, 30 * 60 * 1000);
});

test("checkpoint persists the container snapshot handle and D1 counter", async () => {
  const snapshot = { id: "snapshot-456", size: 8192 };
  const storage = memoryStorage({
    coding_workspace_metadata: { taskId: "task-2", repository: "owner/repo" },
  });
  const updates = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              async run() {
                updates.push({ sql, values });
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
  const container = {
    running: true,
    async snapshotContainer(options) {
      assert.deepEqual(options, {});
      return snapshot;
    },
    async setInactivityTimeout() {},
  };
  const workspace = new CodingWorkspace(makeContext(container, storage), env);
  const result = await workspace.checkpoint(container, "task-2");

  assert.deepEqual(storage.values.get("coding_workspace_snapshot"), snapshot);
  assert.equal(storage.values.get("coding_workspace_metadata").taskId, "task-2");
  assert.equal(storage.values.get("coding_workspace_metadata").repository, "owner/repo");
  assert.ok(storage.values.get("coding_workspace_metadata").snapshotAt);
  assert.equal(result.saved, true);
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /snapshot_count=snapshot_count\+1/);
  assert.equal(updates[0].values[2], "task-2");
});

test("coding workspace refuses GitHub publication without a consumed exact owner approval", async () => {
  const repository = "owner/repo";
  const statements = [];
  const env = {
    CLOUDPILOT_CODING_ALLOWED_REPOSITORIES: repository,
    DB: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              async first() {
                statements.push({ sql, values });
                if (sql.includes("SELECT repository FROM coding_sessions")) return { repository };
                if (sql.includes("SELECT t.id,t.owner_id")) {
                  return {
                    id: "task-3", owner_id: "owner-3", status: "running",
                    approval_status: "approved", plan_status: "approved",
                  };
                }
                if (sql.includes("SELECT * FROM coding_sessions")) {
                  return {
                    task_id: "task-3", owner_id: "owner-3", repository,
                    branch: "main", status: "active",
                  };
                }
                if (sql.includes("SELECT id,task_id,step_id,owner_id,status,action_hash,consumed_at")) return null;
                return null;
              },
              async run() {
                statements.push({ sql, values });
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
  const storage = memoryStorage({
    coding_workspace_metadata: { taskId: "task-3", repository },
  });
  let gitCommands = 0;
  const container = {
    running: true,
    async setInactivityTimeout() {},
    async exec() { gitCommands++; throw new Error("Git must not run without approval"); },
  };
  const workspace = new CodingWorkspace(makeContext(container, storage), env);
  await assert.rejects(
    workspace.execute({
      operation: "commit_push",
      message: "Publish reviewed change",
      expected_diff_sha256: "a".repeat(64),
    }, {
      taskId: "task-3",
      ownerId: "owner-3",
      stepId: "step-4",
      approvalId: "approval-3",
      actionHash: "b".repeat(64),
    }),
    /Exact owner step approval is not consumed/,
  );
  assert.ok(statements.some((item) => item.sql.includes("status='consumed'")));
  assert.equal(gitCommands, 0);
});
