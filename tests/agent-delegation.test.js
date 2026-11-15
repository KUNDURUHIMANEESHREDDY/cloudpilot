import test from "node:test";
import assert from "node:assert/strict";
import { AgentCoordinator } from "../dist/packages/agents/src/coordinator.js";
import { GenericAgentExecutor } from "../dist/packages/agents/src/generic-executor.js";
import { DelegationError, MAX_DELEGATION_DEPTH } from "../dist/packages/agents/src/delegation.js";
import { validatePlan } from "../dist/packages/agents/src/planner.js";
import { buildAgentCatalogue } from "../dist/packages/agents/src/catalogue.js";

const ownerId = "00000000-0000-4000-8000-000000000001";

const DELEGATION_TEST_CAPABILITIES = ["research.search", "project.quality.evaluate"];
const DELEGATION_TEST_CATALOGUE = buildAgentCatalogue([
  { id: "delegation-controller", name: "Delegation Controller", department: "intelligence", capabilities: [...DELEGATION_TEST_CAPABILITIES], maxConcurrentTasks: 3, systemPrompt: "Test-only delegation controller." },
  { id: "innovation-architect", name: "Innovation Architect", department: "innovation", capabilities: [...DELEGATION_TEST_CAPABILITIES], maxConcurrentTasks: 2, systemPrompt: "Test-only delegated worker." },
  { id: "operations-runner", name: "Operations Runner", department: "operations", capabilities: [...DELEGATION_TEST_CAPABILITIES], maxConcurrentTasks: 2, systemPrompt: "Test-only delegated worker." },
  { id: "security-officer", name: "Security Officer", department: "security", capabilities: [...DELEGATION_TEST_CAPABILITIES], maxConcurrentTasks: 1, systemPrompt: "Test-only delegated worker." }
]);

function makeCoordinator(executors) {
  return new AgentCoordinator(executors, 6, DELEGATION_TEST_CATALOGUE);
}

function step(id, agentId, capabilities, dependsOn = [], risk = "low") {
  return { id, agentId, objective: "Complete the bounded step and return evidence.", capabilities, risk, dependsOn };
}

function planOf(steps) {
  return validatePlan("task-delegation", { version: 1, steps }, "unit-test", "test-model", "low", undefined, DELEGATION_TEST_CATALOGUE);
}

test("an agent can delegate a bounded subtask to another agent and receive its result", async () => {
  const calls = [];
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      calls.push("parent:" + context.step.agentId);
      const delegated = await context.delegation.delegate({
        delegateTo: "innovation-architect",
        objective: "Evaluate the gathered evidence.",
        capabilities: ["project.quality.evaluate"],
        risk: "low"
      });
      calls.push("parent-resumed");
      return { delegated };
    } },
    { agentId: "innovation-architect", async execute(context) {
      calls.push("child:" + context.step.agentId);
      assert.equal(context.step.objective, "Evaluate the gathered evidence.");
      return { score: 7 };
    } }
  ]);
  const result = await coordinator.execute(planOf([
    step("research", "delegation-controller", ["research.search", "project.quality.evaluate"])
  ]), new AbortController().signal, ownerId);
  assert.deepEqual(calls, ["parent:delegation-controller", "child:innovation-architect", "parent-resumed"]);
  assert.deepEqual(result.research, { delegated: { score: 7 } });
});

test("delegation cannot escalate capabilities beyond the parent step grant", async () => {
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      return context.delegation.delegate({
        delegateTo: "innovation-architect",
        objective: "Try to write to the repository.",
        capabilities: ["github.write"],
        risk: "low"
      });
    } },
    { agentId: "innovation-architect", async execute() { return {}; } }
  ]);
  await assert.rejects(
    () => coordinator.execute(planOf([
      step("research", "delegation-controller", ["research.search", "project.quality.evaluate"])
    ]), new AbortController().signal, ownerId),
    (error) => error instanceof DelegationError && /outside the parent step or target agent grant/.test(error.message)
  );
});

test("delegation rejects cycles and self-delegation", async () => {
  let childStarted = false;
  let parentExecutions = 0;
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      parentExecutions += 1;
      return context.delegation.delegate({
        delegateTo: "delegation-controller",
        objective: "Delegate to myself.",
        capabilities: ["research.search"],
        risk: "low"
      });
    } },
    { agentId: "innovation-architect", async execute() { childStarted = true; return {}; } }
  ]);
  await assert.rejects(
    () => coordinator.execute(planOf([
      step("research", "delegation-controller", ["research.search"])
    ]), new AbortController().signal, ownerId),
    (error) => error instanceof DelegationError && /cycle/.test(error.message)
  );
  assert.equal(childStarted, false);
  assert.equal(parentExecutions, 1, "self-delegation is rejected before re-entering the root agent");
});

test("delegation enforces the hard chain depth limit", async () => {
  const depthSeen = [];
  const makeDelegate = (next, capabilities) => async (context) => {
    depthSeen.push(context.step.agentId);
    return context.delegation.delegate({
      delegateTo: next,
      objective: "Pass the work one hop deeper.",
      capabilities,
      risk: "low"
    });
  };
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", execute: makeDelegate("innovation-architect", ["project.quality.evaluate"]) },
    { agentId: "innovation-architect", execute: makeDelegate("operations-runner", ["project.quality.evaluate"]) },
    { agentId: "operations-runner", execute: makeDelegate("security-officer", ["project.quality.evaluate"]) },
    { agentId: "security-officer", execute: makeDelegate("delegation-controller", ["project.quality.evaluate"]) }
  ]);
  await assert.rejects(
    () => coordinator.execute(planOf([
      step("root", "delegation-controller", ["research.search", "project.quality.evaluate"])
    ]), new AbortController().signal, ownerId),
    (error) => error instanceof DelegationError && /depth limit/.test(error.message)
  );
  assert.equal(depthSeen.length, MAX_DELEGATION_DEPTH + 1, "the root agent plus the maximum number of delegated hops execute");
});

test("delegation cannot raise the risk classification of the parent step", async () => {
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      return context.delegation.delegate({
        delegateTo: "innovation-architect",
        objective: "Do something riskier than my grant.",
        capabilities: ["project.quality.evaluate"],
        risk: "high"
      });
    } },
    { agentId: "innovation-architect", async execute() { return {}; } }
  ]);
  await assert.rejects(
    () => coordinator.execute(planOf([
      step("research", "delegation-controller", ["research.search", "project.quality.evaluate"])
    ]), new AbortController().signal, ownerId),
    (error) => error instanceof DelegationError && /risk cannot exceed/.test(error.message)
  );
});

test("delegation requires a registered executor for the target agent", async () => {
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      return context.delegation.delegate({
        delegateTo: "nonexistent-agent",
        objective: "Delegate into the void.",
        capabilities: ["research.search"],
        risk: "low"
      });
    } }
  ]);
  await assert.rejects(
    () => coordinator.execute(planOf([
      step("research", "delegation-controller", ["research.search"])
    ]), new AbortController().signal, ownerId),
    (error) => error instanceof DelegationError && /no registered executor/.test(error.message)
  );
});

test("delegated subtasks emit lifecycle events and inherit abort propagation", async () => {
  const events = [];
  const controller = new AbortController();
  const coordinator = makeCoordinator([
    { agentId: "delegation-controller", async execute(context) {
      return context.delegation.delegate({
        delegateTo: "innovation-architect",
        objective: "Evaluate with lifecycle events.",
        capabilities: ["project.quality.evaluate"],
        risk: "low"
      });
    } },
    { agentId: "innovation-architect", async execute() { return { ok: true }; } }
  ]);
  const result = await coordinator.execute(planOf([
    step("research", "delegation-controller", ["research.search", "project.quality.evaluate"])
  ]), controller.signal, ownerId, {}, {
    onStarted: async (stepId, agentId) => events.push(["started", stepId, agentId]),
    onCompleted: async (stepId, result2, agentId) => events.push(["completed", stepId, agentId, result2])
  });
  assert.deepEqual(result.research, { ok: true });
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], ["started", "research", "delegation-controller"]);
  assert.equal(events[1][1].startsWith("research.d"), true);
  assert.equal(events[1][2], "innovation-architect");
  assert.deepEqual(events[3][3], { ok: true });
});

test("GenericAgentExecutor routes a delegate reply through the coordinator gateway", async () => {
  const definition = {
    id: "delegation-controller",
    name: "Delegation Controller",
    department: "intelligence",
    capabilities: ["research.search", "project.quality.evaluate"],
    maxConcurrentTasks: 2
  };
  let completionCount = 0;
  const providers = {
    async complete() {
      completionCount += 1;
      const output = completionCount === 1
        ? {
            type: "delegate",
            delegateTo: "innovation-architect",
            objective: "Score the evidence.",
            capabilities: ["project.quality.evaluate"],
            risk: "low"
          }
        : { type: "final", result: null };
      return {
        output: JSON.stringify(output),
        provider: "unit-test",
        model: "test-model"
      };
    }
  };
  const tools = {
    async resumeApproved() { return []; },
    async invoke() { return {}; }
  };
  const executor = new GenericAgentExecutor(definition, providers, tools, 5);
  const coordinator = makeCoordinator([
    executor,
    { agentId: "innovation-architect", async execute(context) {
      assert.equal(context.step.objective, "Score the evidence.");
      return { score: 9 };
    } }
  ]);
  const result = await coordinator.execute(planOf([
    step("research", "delegation-controller", ["research.search", "project.quality.evaluate"])
  ]), new AbortController().signal, ownerId);
  assert.equal(result.research.agentId, "delegation-controller");
  assert.equal(result.research.toolCalls, 1);
  assert.deepEqual(result.research.result, null);
});

test("GenericAgentExecutor refuses to delegate when no gateway is present", async () => {
  const definition = {
    id: "delegation-controller",
    name: "Delegation Controller",
    department: "intelligence",
    capabilities: ["research.search"],
    maxConcurrentTasks: 1
  };
  const executor = new GenericAgentExecutor(definition, {
    async complete() {
      return {
        output: JSON.stringify({ type: "delegate", delegateTo: "innovation-architect", objective: "x", capabilities: ["research.search"], risk: "low" }),
        provider: "unit-test", model: "test-model"
      };
    }
  }, { async resumeApproved() { return []; }, async invoke() { return {}; } }, 5);
  await assert.rejects(
    () => executor.execute({
      taskId: "task-1", ownerId, step: step("solo", "delegation-controller", ["research.search"]),
      dependencyResults: {}, signal: new AbortController().signal
    }),
    /delegation is not available/
  );
});
