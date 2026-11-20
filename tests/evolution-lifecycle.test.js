import test from "node:test";
import assert from "node:assert/strict";
import { EvolutionEngine } from "../dist/packages/organization/src/evolution.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const APPROVAL = "22222222-2222-4222-8222-222222222222";
const ROLLBACK_APPROVAL = "33333333-3333-4333-8333-333333333333";

/** In-memory OrganizationStore subset covering the evolution proposal lifecycle. */
function proposalStore() {
  const proposals = new Map();
  let sequence = 0;
  return {
    proposals,
    async createProposal(input) {
      sequence += 1;
      const record = {
        id: "proposal-" + sequence,
        owner_id: input.ownerId,
        task_id: input.taskId ?? null,
        audit_id: input.auditId ?? null,
        title: input.title,
        rationale: input.rationale,
        changes: input.changes,
        baseline: input.baseline,
        validation: null,
        status: "proposed",
        approval_id: null,
        applied_commits: [],
        rollback_commits: [],
        ci_status: null,
        rolled_back_at: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      proposals.set(record.id, record);
      return record;
    },
    async getProposal(ownerId, proposalId) {
      const record = proposals.get(proposalId);
      return record && record.owner_id === ownerId ? record : null;
    },
    async updateProposal(ownerId, proposalId, update) {
      const record = proposals.get(proposalId);
      if (!record || record.owner_id !== ownerId) throw new Error("Evolution proposal not found");
      if (update.status) record.status = update.status;
      if (update.validation !== undefined) record.validation = update.validation;
      if (update.baseline !== undefined) record.baseline = update.baseline;
      if (update.approvalId !== undefined) record.approval_id = update.approvalId;
      if (update.appliedCommits !== undefined) record.applied_commits = update.appliedCommits;
      if (update.rollbackCommits !== undefined) record.rollback_commits = update.rollbackCommits;
      if (update.ciStatus !== undefined) record.ci_status = update.ciStatus;
      if (update.rolledBack) record.rolled_back_at = new Date();
      record.updated_at = new Date();
      return record;
    }
  };
}

/** Fake GitHub repository: main-branch files, commits and workflow runs. */
function fakeRepository(initialFiles, runs = []) {
  const files = new Map(Object.entries(initialFiles).map(([path, content]) => [path, { content, sha: "sha-" + path }]));
  let commitSequence = 0;
  const commits = [];
  return {
    files,
    commits,
    async getFile(repository, path) {
      const file = files.get(path);
      if (!file) throw new Error("HTTP 404 Not Found");
      return { path, sha: file.sha, content: file.content };
    },
    async putFile(input) {
      commitSequence += 1;
      const sha = "commit-" + commitSequence;
      files.set(input.path, { content: input.content, sha: "sha-" + commitSequence });
      commits.push({ path: input.path, commitSha: sha, message: input.message });
      return { commitSha: sha, contentSha: "content-" + commitSequence };
    },
    async deleteFile(input) {
      commitSequence += 1;
      const sha = "commit-" + commitSequence;
      files.delete(input.path);
      commits.push({ path: input.path, commitSha: sha, message: input.message });
      return { commitSha: sha };
    },
    async getCommitChecks() {
      return { total_count: 0, check_runs: [] };
    },
    async listWorkflowRuns() {
      return runs;
    }
  };
}

function fakeSandbox(results) {
  const calls = [];
  const queue = [...results];
  return {
    calls,
    async run(request) {
      calls.push(request);
      const next = queue.shift() ?? { exitCode: 0, timedOut: false };
      return {
        exitCode: next.exitCode,
        timedOut: next.timedOut ?? false,
        durationMs: 12,
        stdout: next.stdout ?? "",
        stderr: next.stderr ?? "",
        outputTruncated: false
      };
    }
  };
}

function harness({ sandboxResults = [{ exitCode: 0 }], repository } = {}) {
  const store = proposalStore();
  const repo = repository ?? fakeRepository({
    "docs/DECISIONS.md": "## Decisions\n\nOriginal text.\n"
  });
  const sandbox = fakeSandbox(sandboxResults);
  const engine = new EvolutionEngine({
    store,
    repository: repo,
    sandbox,
    repositoryName: "KUNDURUHIMANEESHREDDY/cloudpilot"
  });
  return { store, repo, sandbox, engine };
}

const CHANGE_SET = {
  version: 1,
  changes: [
    { path: "docs/DECISIONS.md", content: "## Decisions\n\nUpdated after the audit.\n", message: "Document the decision" },
    { path: "docs/NEW-DECISION.md", content: "# New decision\n", message: "Record the new decision" }
  ]
};

test("self-evolution lifecycle runs sandbox, approval, commit, CI and rollback end to end", async () => {
  const repository = fakeRepository({ "docs/DECISIONS.md": "## Decisions\n\nOriginal text.\n" }, [
    { id: 501, status: "in_progress", conclusion: null, head_sha: "commit-2", html_url: "https://example.test/run/501", created_at: "2026-11-20T00:00:00Z", event: "push" }
  ]);
  const { store, engine, sandbox } = harness({ repository });

  // 1. Propose: schema-validated and persisted as proposed.
  const created = await engine.propose({
    ownerId: OWNER,
    title: "Tighten decision log",
    rationale: "The audit found an undocumented decision.",
    changes: CHANGE_SET
  });
  assert.equal(created.status, "proposed");
  assert.equal(created.id, "proposal-1");

  // 2. Sandbox: the change set is verified before it may be applied.
  const validated = await engine.validate(OWNER, created.id);
  assert.equal(validated.proposal.status, "validated");
  assert.equal(validated.validation.syntax.passed, true);
  assert.equal(sandbox.calls.length, 1);
  assert.ok(sandbox.calls[0].files["docs/NEW-DECISION.md"], "sandbox received the new file");

  // 3. Approval: no owner approval id means no commit.
  await assert.rejects(
    () => engine.apply({ ownerId: OWNER, proposalId: created.id, approvalId: "", actorId: "agent-1" }),
    /consumed owner approval id/
  );
  assert.equal(repository.commits.length, 0, "nothing was written without an approval");

  // 4. Commit: the applied change set is committed with an audit trail and baseline.
  const applied = await engine.apply({ ownerId: OWNER, proposalId: created.id, approvalId: APPROVAL, actorId: "agent-1" });
  assert.equal(applied.proposal.status, "applied");
  assert.equal(applied.proposal.approval_id, APPROVAL);
  assert.equal(applied.commits.length, 2);
  assert.match(repository.commits[0].message, /cloudpilot-evolution:proposal-1/);
  assert.equal(repository.files.get("docs/DECISIONS.md").content, CHANGE_SET.changes[0].content);
  assert.ok(repository.files.has("docs/NEW-DECISION.md"));
  const baseline = applied.proposal.baseline;
  assert.equal(baseline.files.find((file) => file.path === "docs/DECISIONS.md").content, "## Decisions\n\nOriginal text.\n");
  assert.equal(baseline.files.find((file) => file.path === "docs/NEW-DECISION.md").existed, false);

  // 5. CI: the run for the applied commit is observed and persisted.
  const ci = await engine.ciStatus(OWNER, created.id);
  assert.equal(ci.ci.state, "pending");
  assert.equal(ci.ci.workflowRunId, 501);
  assert.equal(ci.ci.commitSha, "commit-2", "CI is read for the last applied commit");
  assert.equal(store.proposals.get(created.id).ci_status.state, "pending");

  // 6. Rollback: requires its own approval, restores the baseline, and keeps both commit sets.
  await assert.rejects(
    () => engine.rollback({ ownerId: OWNER, proposalId: created.id, approvalId: "not-an-approval", actorId: "agent-1" }),
    /consumed owner approval id/
  );
  const rolledBack = await engine.rollback({ ownerId: OWNER, proposalId: created.id, approvalId: ROLLBACK_APPROVAL, actorId: "agent-1" });
  assert.equal(rolledBack.proposal.status, "rolled_back");
  assert.ok(rolledBack.proposal.rolled_back_at);
  assert.equal(repository.files.get("docs/DECISIONS.md").content, "## Decisions\n\nOriginal text.\n");
  assert.equal(repository.files.has("docs/NEW-DECISION.md"), false, "rollback deletes files the change set created");
  assert.equal(rolledBack.proposal.applied_commits.length, 2, "applied commits stay in the audit trail");
  assert.equal(rolledBack.proposal.rollback_commits.length, 2);

  // A second rollback is refused rather than replaying side effects.
  await assert.rejects(
    () => engine.rollback({ ownerId: OWNER, proposalId: created.id, approvalId: ROLLBACK_APPROVAL, actorId: "agent-1" }),
    /Only an applied proposal/
  );
});

test("a failing sandbox verification blocks apply and records the failure", async () => {
  const { store, engine, repo } = harness({ sandboxResults: [{ exitCode: 1, stderr: "SyntaxError: Unexpected token" }] });
  const created = await engine.propose({
    ownerId: OWNER,
    title: "Broken change",
    rationale: "Should fail verification.",
    changes: CHANGE_SET
  });
  const result = await engine.validate(OWNER, created.id);
  assert.equal(result.validation.syntax.passed, false);
  assert.equal(result.proposal.status, "validation_failed");
  assert.equal(store.proposals.get(created.id).status, "validation_failed");
  await assert.rejects(
    () => engine.apply({ ownerId: OWNER, proposalId: created.id, approvalId: APPROVAL, actorId: "agent-1" }),
    /sandbox validation/
  );
  assert.equal(repo.commits.length, 0);
  assert.equal(repo.files.get("docs/DECISIONS.md").content, "## Decisions\n\nOriginal text.\n");
});

test("CI observation reports failures for the applied commit", async () => {
  const repository = fakeRepository({ "docs/DECISIONS.md": "old\n" }, [
    { id: 777, status: "completed", conclusion: "failure", head_sha: "commit-2", html_url: "https://example.test/run/777", created_at: "2026-11-20T00:00:00Z", event: "push" }
  ]);
  const { engine, store } = harness({ repository });
  const created = await engine.propose({ ownerId: OWNER, title: "Change", rationale: "Reason", changes: CHANGE_SET });
  await engine.validate(OWNER, created.id);
  await engine.apply({ ownerId: OWNER, proposalId: created.id, approvalId: APPROVAL, actorId: "agent-1" });
  const ci = await engine.ciStatus(OWNER, created.id);
  assert.equal(ci.ci.state, "failure");
  assert.equal(ci.ci.workflowConclusion, "failure");
  // A red CI run is evidence for rollback, not an automatic rollback.
  assert.equal((await engine.ciStatus(OWNER, created.id)).proposalId, created.id);
  assert.equal(store.proposals.get(created.id).status, "applied");
  assert.equal(store.proposals.get(created.id).ci_status.state, "failure");
});
