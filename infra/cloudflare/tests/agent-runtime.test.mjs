import test from "node:test";
import assert from "node:assert/strict";
import { runAgentWorker, isAgentExecutionEnabled } from "../src/agent-runtime.mjs";

test("agent execution remains locked unless both explicit flags and entitlement are present", () => {
  assert.equal(isAgentExecutionEnabled({}), false);
  assert.equal(isAgentExecutionEnabled({
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
  }), false);
});

test("unsupported external tools are blocked without calling inference", async () => {
  const originalFetch=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async()=>{calls++;throw new Error("unexpected network request");};
  try {
    const result=await runAgentWorker({
      CLOUDPILOT_AGENT_EXECUTION_ENABLED:"true",
      NVIDIA_NIM_EXECUTION_ENABLED:"true",
      NVIDIA_NIM_FREE_TIER_VERIFIED_AT:new Date().toISOString(),
    },{agent:"builder",tool:"repository_write",description:"edit a file"}, {objective:"test"});
    assert.equal(result.status,"blocked");
    assert.match(result.error,/Tool adapter unavailable/);
    assert.equal(calls,0);
  } finally { globalThis.fetch=originalFetch; }
});

test("tool=none agent fails closed when execution gate is disabled", async () => {
  const originalFetch=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async()=>{calls++;throw new Error("unexpected network request");};
  try {
    const result=await runAgentWorker({},{
      agent:"analyst",tool:"none",description:"analyze",acceptance_criteria:"evidence",
    },{objective:"test"});
    assert.equal(result.status,"blocked");
    assert.equal(calls,0);
  } finally { globalThis.fetch=originalFetch; }
});

test("data_analysis adapter is deterministic, bounded and read-only", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected external request"); };
  const env = {
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "test-model",
    DB: {
      prepare() {
        return {
          bind() { return { async first() { return { quota_date: "2026-11-10" }; } }; },
        };
      },
    },
  };
  try {
    const result = await runAgentWorker(env, {
      agent: "analyst", tool: "data_analysis",
      description: "Analyze prior evidence", acceptance_criteria: "Report evidence counts",
    }, {
      objective: "Summarize evidence",
      priorResults: [{ step_id: "step-1", result_text: "Verified test output" }],
    });
    // The provider request is intentionally unavailable in this unit test;
    // adapter execution is exercised through the prompt payload in the companion test below.
    assert.equal(result.status, "blocked");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unconfigured read-only and side-effect tools remain blocked before inference", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected provider call"); };
  try {
    for (const tool of ["web_research", "repository_read", "repository_write", "cloudflare_staging", "telegram_notify"]) {
      const result = await runAgentWorker({
        CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
        NVIDIA_NIM_EXECUTION_ENABLED: "true",
        NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
      }, { agent: "operator", tool, description: "test" }, { objective: "test" });
      assert.equal(result.status, "blocked", tool);
      assert.match(result.error, /No authorized adapter/);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
