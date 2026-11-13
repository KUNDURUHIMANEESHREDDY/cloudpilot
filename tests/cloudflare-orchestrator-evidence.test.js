import test from "node:test";
import assert from "node:assert/strict";
import { evaluateOrchestratorStep } from "../infra/cloudflare/src/orchestrator.mjs";
import { hasAcceptedStepEvidence } from "../infra/cloudflare/src/d1-agent-dispatch.mjs";
import { verifyRepositoryWriteEvidence } from "../infra/cloudflare/src/tool-adapters.mjs";

function acceptedResult(tool, output) {
  return JSON.stringify({
    tool,
    adapter_status: "completed",
    adapter_output: JSON.stringify(output),
  });
}

test("repository writes require independent GitHub read-after-write evidence", async () => {
  const step = { tool: "repository_write", risk: "high", tool_input: {} };
  const result = await evaluateOrchestratorStep({}, null, {
    step,
    stepApprovalVerified: true,
    result: acceptedResult("repository_write", {
      verification: {
        status: "verified",
        method: "github_contents_read_after_write",
        file_sha: "a".repeat(40),
        commit_sha: "b".repeat(40),
      },
    }),
  });
  assert.equal(result.decision, "accepted");
  assert.equal(result.verification.method, "github_contents_read_after_write");
});

test("repository write adapter success without independent verification is held for review", async () => {
  const step = { tool: "repository_write", risk: "high", tool_input: {} };
  const result = await evaluateOrchestratorStep({}, null, {
    step,
    stepApprovalVerified: true,
    result: acceptedResult("repository_write", { commit: "b".repeat(40) }),
  });
  assert.equal(result.decision, "human_review");
  assert.equal(result.accepted, false);
});

test("Telegram notification completion requires a provider acknowledgement for the owner chat", async () => {
  const step = { tool: "telegram_notify", risk: "high", tool_input: {} };
  const result = await evaluateOrchestratorStep({ TELEGRAM_OWNER_ID: "8593447241" }, null, {
    step,
    stepApprovalVerified: true,
    result: acceptedResult("telegram_notify", {
      verification: {
        status: "provider_acknowledged",
        provider: "telegram",
        chat_id: "8593447241",
        message_id: 42,
      },
    }),
  });
  assert.equal(result.decision, "accepted");
  assert.equal(result.verification.message_id, 42);
});

test("finalization rejects succeeded side effects without their independent evidence", () => {
  const row = {
    tool: "repository_write",
    status: "succeeded",
    result_text: "write completed",
    evaluation_json: JSON.stringify({ decision: "accepted", accepted: true, rationale: "adapter said success" }),
  };
  assert.equal(hasAcceptedStepEvidence([row]), false);
});

test("finalization accepts repository writes only with verified read-after-write evidence", () => {
  const verification = {
    status: "verified",
    method: "github_contents_read_after_write",
    file_sha: "a".repeat(40),
    commit_sha: "b".repeat(40),
  };
  const row = {
    tool: "repository_write",
    status: "succeeded",
    result_text: "write and read-after-write verification completed",
    evaluation_json: JSON.stringify({ decision: "accepted", accepted: true, rationale: "verified", verification }),
  };
  assert.equal(hasAcceptedStepEvidence([row]), true);
});

test("finalization accepts staging deployment only with workflow health and readiness evidence", () => {
  const verification = {
    status: "verified",
    method: "workflow_health_and_readiness",
    health: "ok",
    ready: true,
    workflow_run_url: "https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/123",
    commit: "c".repeat(40),
  };
  const row = {
    tool: "cloudflare_staging",
    status: "succeeded",
    result_text: "staging deploy verified",
    evaluation_json: JSON.stringify({ decision: "accepted", accepted: true, rationale: "verified", verification }),
  };
  assert.equal(hasAcceptedStepEvidence([row]), true);
});

test("repository write verification rejects a read-back with different content or blob SHA", () => {
  const writeResult = { content: { sha: "a".repeat(40) }, commit: { sha: "b".repeat(40) } };
  const readBack = {
    type: "file",
    sha: "a".repeat(40),
    encoding: "base64",
    content: Buffer.from("approved content", "utf8").toString("base64"),
  };
  const evidence = verifyRepositoryWriteEvidence("approved content", writeResult, readBack);
  assert.equal(evidence.status, "verified");
  assert.throws(() => verifyRepositoryWriteEvidence("different content", writeResult, readBack), /read-after-write verification/);
  assert.throws(() => verifyRepositoryWriteEvidence("approved content", writeResult, { ...readBack, sha: "c".repeat(40) }), /read-after-write verification/);
});

test("finalization verifies read-only staging health checks from their adapter evidence", () => {
  const row = {
    tool: "cloudflare_staging",
    input_json: JSON.stringify({ tool_input: { environment: "staging", operation: "verify" } }),
    status: "succeeded",
    result_text: JSON.stringify({
      tool: "cloudflare_staging",
      adapter_status: "completed",
      adapter_output: JSON.stringify({ environment: "staging", health: "ok", ready: true, planner: "d1-native" }),
    }),
    evaluation_json: JSON.stringify({ decision: "accepted", accepted: true, rationale: "Staging health and readiness were checked." }),
  };
  assert.equal(hasAcceptedStepEvidence([row]), true);
});
