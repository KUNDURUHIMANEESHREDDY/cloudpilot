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
