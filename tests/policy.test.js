import test from "node:test";
import assert from "node:assert/strict";
import { authorizeAction } from "../dist/packages/policy/src/index.js";

test("positive-cost inference is allowed subject to normal risk policy", () => {
  const result = authorizeAction({ kind: "model_inference", estimatedCostInr: 125.5 }, "low");
  assert.equal(result.allowed, true);
  assert.equal(result.requiresApproval, false);
});
test("paid external search is allowed subject to normal risk policy", () => {
  const result = authorizeAction({ kind: "external_search", estimatedCostInr: 0.75 }, "low");
  assert.equal(result.allowed, true);
  assert.equal(result.requiresApproval, false);
});
test("invalid inference cost estimates still fail closed", () => {
  for (const estimatedCostInr of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(authorizeAction({ kind: "model_inference", estimatedCostInr }, "low").allowed, false);
  }
});
test("repository visibility changes require approval", () => {
  const result = authorizeAction({ kind: "repository_write", visibilityChange: true }, "low");
  assert.equal(result.allowed, true);
  assert.equal(result.requiresApproval, true);
});
test("unallowlisted external messages are denied", () => {
  assert.equal(authorizeAction({ kind: "external_message", recipientAllowlisted: false }, "low").allowed, false);
});
test("sensitive operations require approval", () => {
  for (const kind of ["production_deploy", "destructive_operation", "permission_change"]) {
    const result = authorizeAction({ kind }, "low");
    assert.equal(result.allowed, true);
    assert.equal(result.requiresApproval, true);
  }
});
test("high-risk work requires approval", () => {
  assert.equal(authorizeAction({ kind: "repository_read" }, "high").requiresApproval, true);
});
test("agent creation and permission changes are always approval-gated", () => {
  for (const kind of ["agent_creation", "permission_change", "system_change"]) {
    const result = authorizeAction({ kind }, "low");
    assert.equal(result.allowed, true);
    assert.equal(result.requiresApproval, true);
  }
});
