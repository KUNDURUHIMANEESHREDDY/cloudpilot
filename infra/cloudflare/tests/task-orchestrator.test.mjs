import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createTaskPlan, isNvidiaNimExecutionReady } from "../src/task-orchestrator.mjs";

test("staged Wrangler config uses the reviewed NVIDIA model alias and keeps inference disabled", async () => {
  const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(config, /^NVIDIA_NIM_MODEL = "stg\/nvidia\/nemotron-3\.5-bolt-e4b"$/m);
  assert.match(config, /^NVIDIA_NIM_EXECUTION_ENABLED = "false"$/m);
});

test("NVIDIA task planning remains locked without current zero-cost entitlement", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("inference must not run"); };
  try {
    const env = {
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stg/nvidia/nemotron-3.5-bolt-e4b",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
    };
    assert.equal(isNvidiaNimExecutionReady(env), false);
    const result = await createTaskPlan(env, { taskId: "tg-1", description: "test task" });
    assert.equal(result.state, "awaiting_provider");
    assert.match(result.reply, /paused/);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NVIDIA task planning requires explicit execution enablement as well as entitlement", () => {
  const env = {
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "stg/nvidia/nemotron-3.5-bolt-e4b",
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_EXECUTION_ENABLED: "false",
  };
  assert.equal(isNvidiaNimExecutionReady(env), false);
});

test("NVIDIA task planning requires API key and model configuration", () => {
  const verifiedAt = new Date().toISOString();
  assert.equal(isNvidiaNimExecutionReady({
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: verifiedAt,
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_MODEL: "stg/nvidia/nemotron-3.5-bolt-e4b",
  }), false);
  assert.equal(isNvidiaNimExecutionReady({
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: verifiedAt,
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_API_KEY: "test-key",
  }), false);
});

test("duplicate Telegram delivery replays the persisted draft without another provider request", async () => {
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error("a persisted plan must be replayed without inference");
  };
  try {
    const storedPlan = {
      version: 1,
      kind: "draft_execution_plan",
      requiresApproval: true,
      content: "1. Inspect the repository\n2. Propose a bounded change",
      provider: "nvidia-nim",
      model: "stg/nvidia/nemotron-3.5-bolt-e4b",
    };
    const env = {
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stg/nvidia/nemotron-3.5-bolt-e4b",
      NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      DB: {
        prepare(sql) {
          assert.match(sql, /^SELECT id, plan_json FROM execution_plans/);
          return {
            bind(taskId) {
              assert.equal(taskId, "tg-42");
              return {
                first: async () => ({ id: "plan-tg-42", plan_json: JSON.stringify(storedPlan) }),
              };
            },
          };
        },
      },
    };

    const result = await createTaskPlan(env, { taskId: "tg-42", description: "inspect the repo" });
    assert.equal(result.state, "succeeded");
    assert.match(result.reply, /Plan ID: plan-tg-42/);
    assert.match(result.reply, /Inspect the repository/);
    assert.match(result.reply, /Approval required/);
    assert.equal(providerCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
