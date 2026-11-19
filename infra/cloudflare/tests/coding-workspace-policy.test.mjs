import test from "node:test";
import assert from "node:assert/strict";
import {
  CODING_WORKSPACE_POLICY,
  validateCodingCommand,
  validateCodingOperation,
  validateCodingPatch,
  validateCodingRepository,
  validateWorkspacePath,
} from "../src/coding-workspace-policy.mjs";

const env = {
  CLOUDPILOT_CODING_ALLOWED_REPOSITORIES: "example-owner/sample-repo",
};

test("coding repository access requires an exact configured allowlist entry", () => {
  assert.equal(
    validateCodingRepository("example-owner/sample-repo", env),
    "example-owner/sample-repo",
  );
  assert.throws(
    () => validateCodingRepository("KUNDURUHIMANEESHREDDY/other", env),
    /not present in CLOUDPILOT_CODING_ALLOWED_REPOSITORIES/,
  );
  assert.throws(() => validateCodingRepository("../shadow-hunter", env), /exact owner\/repository/);
});

test("workspace paths reject traversal and credential-bearing locations", () => {
  assert.equal(validateWorkspacePath("apps/api/src/index.ts"), "apps/api/src/index.ts");
  assert.throws(() => validateWorkspacePath("../outside.txt"), /unsafe path segment/);
  assert.throws(() => validateWorkspacePath(".env.production"), /protected/);
  assert.throws(() => validateWorkspacePath("secrets/provider.json"), /protected/);
  assert.throws(() => validateWorkspacePath(".git/config"), /protected/);
});

test("coding patches are bounded and restricted to safe source paths", () => {
  const patch = [
    "diff --git a/apps/api/src/index.ts b/apps/api/src/index.ts",
    "--- a/apps/api/src/index.ts",
    "+++ b/apps/api/src/index.ts",
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n");
  assert.deepEqual(validateCodingPatch(patch).paths, ["apps/api/src/index.ts"]);
  assert.throws(() => validateCodingPatch(patch.replaceAll("apps/api/src/index.ts", "../.env")), /unsafe path segment/);
  assert.throws(() => validateCodingPatch("x".repeat(65 * 1024)), /64 KiB/);
});

test("commands are argv-only, bounded, and do not expose test or build execution", () => {
  assert.deepEqual(validateCodingCommand(["git", "status", "--short"]), ["git", "status", "--short"]);
  assert.throws(() => validateCodingCommand(["bash", "-c", "git status"]), /Shell execution/);
  assert.throws(() => validateCodingCommand(["python3", "-c", "import unittest; unittest.main()"]), /allowlist/);
  assert.throws(() => validateCodingCommand(["node", "--test"]), /allowlist/);
  assert.throws(() => validateCodingCommand(["find", ".", "-exec", "node", "-e", "process.exit()", ";"]), /cannot execute/);
  assert.throws(() => validateCodingCommand(["rg", "--hidden", "secret", "."]), /hidden-file/);
  assert.throws(() => validateCodingCommand(["git", "push", "origin", "main"]), /allowlisted read-only/);
});

test("checkout is restricted to main and commit approvals bind an exact reviewed diff", () => {
  assert.deepEqual(
    validateCodingOperation({
      operation: "checkout",
      repository: "example-owner/sample-repo",
      branch: "main",
    }, env),
    {
      operation: "checkout",
      repository: "example-owner/sample-repo",
      branch: "main",
    },
  );
  assert.throws(
    () => validateCodingOperation({
      operation: "checkout",
      repository: "example-owner/sample-repo",
      branch: "production",
    }, env),
    /restricted to main/,
  );
  assert.throws(
    () => validateCodingOperation({ operation: "commit_push", message: "finish coding" }, env),
    /exact reviewed staged diff/,
  );
  assert.equal(
    validateCodingOperation({
      operation: "commit_push",
      message: "finish coding",
      expected_diff_sha256: "a".repeat(64),
    }, env).expected_diff_sha256,
    "a".repeat(64),
  );
});

test("coding runtime policy keeps tests/checks disabled and main push approval-gated", () => {
  assert.equal(CODING_WORKSPACE_POLICY.testsEnabled, false);
  assert.equal(CODING_WORKSPACE_POLICY.checksEnabled, false);
  assert.equal(CODING_WORKSPACE_POLICY.branch, "main");
  assert.equal(CODING_WORKSPACE_POLICY.directPushRequiresConsumedOwnerApproval, true);
});

test("autonomous sessions are bounded to main and resumable segments", () => {
  assert.deepEqual(
    validateCodingOperation({
      operation: "autonomous_session",
      repository: "example-owner/sample-repo",
    }, env),
    {
      operation: "autonomous_session",
      repository: "example-owner/sample-repo",
      branch: "main",
      max_turns: 6,
      budget_seconds: 200,
    },
  );
  assert.throws(
    () => validateCodingOperation({
      operation: "autonomous_session",
      repository: "example-owner/sample-repo",
      budget_seconds: 211,
    }, env),
    /between 30 and 210/,
  );
  assert.throws(
    () => validateCodingOperation({
      operation: "autonomous_session",
      repository: "example-owner/sample-repo",
      max_turns: 9,
    }, env),
    /between 1 and 8/,
  );
});
