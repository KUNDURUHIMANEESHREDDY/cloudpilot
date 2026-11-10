import test from "node:test";
import assert from "node:assert/strict";
import { processD1NativeApprovedJobs } from "../src/d1-agent-dispatch.mjs";

function enabledEnv(ownerId) {
  return {
    TELEGRAM_OWNER_ID: ownerId,
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_ZERO_COST_LIMIT_INR: "0",
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
  };
}

test("dispatcher fails closed when owner identity is unavailable", async () => {
  let calls = 0;
  const env = enabledEnv("");
  env.DB = { prepare() { calls++; throw new Error("must not query without owner identity"); } };
  const result = await processD1NativeApprovedJobs(env, Date.now(), new Date().toISOString());
  assert.deepEqual(result, { dispatched: 0, reason: "owner_identity_unavailable" });
  assert.equal(calls, 0);
});

test("dispatcher query is scoped to the configured owner and executable task lifecycle", async () => {
  let query = "";
  let bindings = [];
  const env = enabledEnv("owner-123");
  env.DB = {
    prepare(sql) {
      query = sql;
      return {
        bind(...values) {
          bindings = values;
          return { async all() { return { results: [] }; } };
        },
      };
    },
  };
  const now = new Date().toISOString();
  const result = await processD1NativeApprovedJobs(env, Date.now(), now);
  assert.deepEqual(result, { dispatched: 0 });
  assert.match(query, /a\.status='approved' AND a\.owner_id=\?/);
  assert.match(query, /p\.status='approved'/);
  assert.match(query, /t\.status IN \('awaiting_provider','running'\)/);
  assert.deepEqual(bindings, ["owner-123", now]);
});

test("dispatcher performs no D1 reads while execution flags are disabled", async () => {
  let calls = 0;
  const env = {
    TELEGRAM_OWNER_ID: "owner-123",
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "false",
    NVIDIA_NIM_EXECUTION_ENABLED: "false",
    DB: { prepare() { calls++; throw new Error("must not query while locked"); } },
  };
  const result = await processD1NativeApprovedJobs(env, Date.now(), new Date().toISOString());
  assert.equal(result.dispatched, 0);
  assert.equal(result.reason, "agent_execution_disabled");
  assert.equal(calls, 0);
});
