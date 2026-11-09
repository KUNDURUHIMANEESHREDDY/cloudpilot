import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestratorPlan, evaluateOrchestratorStep, replanOrchestratorFailure, ORCHESTRATOR_POLICY } from "../src/orchestrator.mjs";

test("creates a deterministic, approval-gated fallback when model planning is disabled", async () => {
  const plan = await createOrchestratorPlan({}, {}, "Prepare a release checklist");
  assert.equal(plan.version, 2);
  assert.equal(plan.controller, "cloudpilot-central-orchestrator");
  assert.equal(plan.mode, "deterministic_fallback");
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].status, "blocked_pending_approval");
  assert.equal(plan.review.required, true);
  assert.equal(plan.execution.enabled, false);
});

test("does not call inference when explicit model flags are absent", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected inference"); };
  try {
    const plan = await createOrchestratorPlan({
      NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test",
      NVIDIA_NIM_MODEL: "test-model",
    }, {}, "Analyze this project");
    assert.equal(plan.mode, "deterministic_fallback");
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("does not call inference when free entitlement is not verified", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected inference"); };
  try {
    const plan = await createOrchestratorPlan({
      CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED: "true",
      NVIDIA_NIM_PLANNING_ENABLED: "true",
      NVIDIA_NIM_API_KEY: "test",
      NVIDIA_NIM_MODEL: "test-model",
    }, {}, "Analyze this project");
    assert.equal(plan.mode, "deterministic_fallback");
    assert.match(plan.execution.reason, /zero-cost entitlement is not verified/);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("exposes bounded agent and tool routing policy with approval required", () => {
  assert.equal(ORCHESTRATOR_POLICY.maxSteps, 8);
  assert.equal(ORCHESTRATOR_POLICY.executionRequiresApproval, true);
  assert.equal(ORCHESTRATOR_POLICY.modelPlanningRequiresVerifiedFreeEntitlement, true);
  assert.ok(ORCHESTRATOR_POLICY.allowedAgents.includes("verifier"));
  assert.ok(ORCHESTRATOR_POLICY.allowedTools.includes("cloudflare_staging"));
});

test("result evaluation fails closed to human review while model planning is locked", async () => {
  const result = await evaluateOrchestratorStep({}, {}, {
    objective: "Build a tested feature",
    step: { acceptance_criteria: "Tests pass" },
    result: "Done",
  });
  assert.equal(result.decision, "human_review");
  assert.equal(result.accepted, false);
});

test("failure replanning creates a new review-gated proposal without dispatch", async () => {
  const plan = await replanOrchestratorFailure({}, {}, "Deploy staging", {
    description: "Run acceptance tests",
  }, "Health check timed out");
  assert.equal(plan.mode, "deterministic_recovery_draft");
  assert.equal(plan.recovery.requires_owner_review, true);
  assert.equal(plan.review.required, true);
  assert.equal(plan.execution.enabled, false);
  assert.match(plan.objective, /Health check timed out/);
});
