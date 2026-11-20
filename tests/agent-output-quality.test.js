import test from "node:test";
import assert from "node:assert/strict";
import { assessAgentOutput, summarizeAgentOutputQuality, summarizeAgentOutputQualityRows, summarizeToolEvidence } from "../dist/packages/agents/src/output-quality.js";
import { AgentCoordinator } from "../dist/packages/agents/src/coordinator.js";
import { buildAgentCatalogue } from "../dist/packages/agents/src/catalogue.js";
import { validatePlan } from "../dist/packages/agents/src/planner.js";

test("structured outputs with source evidence receive an accepted advisory assessment", () => {
  const assessment = assessAgentOutput({
    objective: "Research the latest deployment guidance and summarize the sources.",
    risk: "low", capabilities: ["research.search"],
    result: { summary: "The sources agree on the deployment prerequisites.", sources: ["https://example.com/docs"] }
  });
  assert.equal(assessment.verdict, "accept");
  assert.equal(assessment.score, 93);
  assert.equal(assessment.enforcement, "advisory");
});

test("a repository write without successful sandbox verification is sent for review", () => {
  const assessment = assessAgentOutput({
    objective: "Implement the requested source change.",
    risk: "medium", capabilities: ["github.file.write", "sandbox.verify"],
    result: { result: { summary: "The patch was committed." }, toolEvidence: [{ capability: "github.file.write", completed: true }] }
  });
  assert.equal(assessment.verdict, "review");
  assert.equal(assessment.dimensions.verification, 0);
  assert.ok(assessment.findings.some((finding) => finding.includes("sandbox verification")));
});

test("a successful isolated verification satisfies the code-change verification gate", () => {
  const toolEvidence = summarizeToolEvidence([
    { capability: "github.file.write", output: { commitSha: "abc123" } },
    { capability: "sandbox.verify", output: { passed: true, exitCode: 0 } }
  ]);
  const assessment = assessAgentOutput({
    objective: "Implement and verify a source change.",
    risk: "high", capabilities: ["github.file.write", "sandbox.verify"],
    result: { summary: "Implemented and verified.", toolEvidence }
  });
  assert.equal(assessment.verdict, "accept");
  assert.equal(assessment.dimensions.verification, 20);
});

test("a deployment dispatch without a subsequent status observation is not accepted", () => {
  const assessment = assessAgentOutput({
    objective: "Deploy the release and verify its health.",
    risk: "critical", capabilities: ["deployment.dispatch", "deployment.status"],
    result: { summary: "Deployment dispatched.", toolEvidence: [{ capability: "deployment.dispatch", completed: true, status: "queued" }] }
  });
  assert.equal(assessment.verdict, "review");
  assert.equal(assessment.dimensions.verification, 0);
});

test("credential material forces rejection without copying the secret into findings", () => {
  const credential = "sk-" + "A".repeat(32);
  const assessment = assessAgentOutput({
    objective: "Return a concise result.",
    risk: "low", capabilities: ["system.observe"],
    result: { summary: "Completed", accidentalCredential: credential }
  });
  assert.equal(assessment.verdict, "reject");
  assert.ok(assessment.findings.some((finding) => finding.includes("credential material")));
  assert.equal(assessment.findings.join(" ").includes(credential), false);
});

test("quality summaries validate scores and report sample confidence", () => {
  const summary = summarizeAgentOutputQuality([
    { score: 90, verdict: "accept" }, { score: 70, verdict: "review" }, { score: 40, verdict: "reject" }
  ]);
  assert.deepEqual(summary, { sampleSize: 3, averageScore: 66.7, accepted: 1, review: 1, rejected: 1, confidence: "low" });
  assert.throws(() => summarizeAgentOutputQuality([{ score: 101, verdict: "accept" }]), /between 0 and 100/);
});

test("persisted output-quality rows ignore malformed or out-of-range historical assessments", () => {
  const summary = summarizeAgentOutputQualityRows([
    { assessment: { score: 90, verdict: "accept" } },
    { assessment: { score: 75, verdict: "review" } },
    { assessment: { score: 101, verdict: "accept" } },
    { assessment: { score: "80", verdict: "accept" } },
    { assessment: { score: 50, verdict: "unknown" } },
    { assessment: null }
  ]);
  assert.deepEqual(summary, {
    sampleSize: 2, averageScore: 82.5, accepted: 1, review: 1,
    rejected: 0, confidence: "low"
  });
});

test("the coordinator emits advisory output-quality assessments before completion", async () => {
  const agent = {
    id: "quality-agent", name: "Quality Agent", department: "intelligence",
    capabilities: ["research.search"], maxConcurrentTasks: 1, systemPrompt: "A test agent."
  };
  const catalogue = buildAgentCatalogue([agent]);
  const coordinator = new AgentCoordinator([{
    agentId: agent.id,
    async execute() { return { summary: "Research completed.", sources: ["https://example.com"] }; }
  }], 1, catalogue);
  const plan = validatePlan("quality-task", {
    version: 1,
    steps: [{
      id: "research", agentId: agent.id, objective: "Research and summarize the evidence.",
      capabilities: ["research.search"], risk: "low", dependsOn: []
    }]
  }, "unit-test", "test-model", "low", "intelligence", catalogue);
  const lifecycle = [];
  const results = await coordinator.execute(plan, new AbortController().signal, "owner", {}, {
    onQualityAssessed: async (stepId, assessment, agentId, executionId) => {
      lifecycle.push(["quality", stepId, assessment.verdict, agentId, executionId]);
    },
    onCompleted: async (stepId) => lifecycle.push(["completed", stepId])
  });
  assert.equal(results.research.summary, "Research completed.");
  assert.equal(lifecycle.length, 2);
  assert.deepEqual(lifecycle[0].slice(0, 4), ["quality", "research", "accept", "quality-agent"]);
  assert.deepEqual(lifecycle[1], ["completed", "research"]);
});
