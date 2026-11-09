import { completeNvidiaNim, isNvidiaNimFreeEntitlementVerified } from "./nvidia-nim.mjs";

const AGENTS = new Set(["researcher", "analyst", "builder", "operator", "verifier"]);
const TOOLS = new Set(["web_research", "data_analysis", "repository_read", "repository_write", "cloudflare_staging", "telegram_notify", "none"]);
const MAX_STEPS = 8;
const MAX_DESCRIPTION = 4000;

const SYSTEM_PROMPT = [
  "You are CloudPilot's task-planning controller. Return only a JSON object, no markdown.",
  "Convert the owner's objective into a safe, executable, ordered plan.",
  "Use only agent values researcher, analyst, builder, operator, verifier.",
  "Use only tool values web_research, data_analysis, repository_read, repository_write, cloudflare_staging, telegram_notify, none.",
  "Do not claim tools or agents have executed. This is a proposal only.",
  "Every step must have a measurable acceptance_criteria string.",
  "Never include secrets, credentials, or instructions to bypass approvals, safety gates, budgets, or access controls.",
  "External side effects, production changes, purchases, messages to third parties, deployments, and destructive operations must be marked high risk and require a separate explicit approval.",
  "Return schema: { title:string, objective:string, steps:[{agent:string,tool:string,description:string,acceptance_criteria:string,risk:'low'|'medium'|'high',depends_on:number[]}] }.",
].join(" ");

function fallbackPlan(objective, reason = "Model planning is disabled; deterministic draft only.") {
  const fragments = objective.split(/(?:\r?\n+|(?<=[.!?])\s+|;\s+)/).map((s) => s.trim()).filter(Boolean).slice(0, MAX_STEPS);
  const steps = (fragments.length ? fragments : [objective]).map((description, index) => ({
    id: "step-" + (index + 1),
    agent: "analyst",
    tool: "none",
    description: description.slice(0, 500),
    acceptance_criteria: "Produce a reviewable result that directly addresses this step; report evidence and unresolved risks.",
    risk: "medium",
    depends_on: index ? [index] : [],
    status: "blocked_pending_approval",
  }));
  return {
    version: 2, controller: "cloudpilot-central-orchestrator", mode: "deterministic_fallback",
    objective, title: objective.slice(0, 120), steps,
    review: { status: "pending", required: true },
    execution: { enabled: false, reason },
  };
}

function parseAndValidatePlan(raw, objective) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Planner output was not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps)
      || typeof parsed.title !== "string" || typeof parsed.objective !== "string"
      || parsed.steps.length < 1 || parsed.steps.length > MAX_STEPS) {
    throw new Error("Planner output did not match the required plan schema");
  }
  const steps = parsed.steps.map((step, index) => {
    if (!step || !AGENTS.has(step.agent) || !TOOLS.has(step.tool)
        || typeof step.description !== "string" || !step.description.trim()
        || typeof step.acceptance_criteria !== "string" || !step.acceptance_criteria.trim()
        || !["low", "medium", "high"].includes(step.risk)
        || !Array.isArray(step.depends_on)
        || step.depends_on.some((n) => !Number.isInteger(n) || n < 1 || n > index)) {
      throw new Error("Planner step " + (index + 1) + " failed agent, tool, dependency, or safety validation");
    }
    return {
      id: "step-" + (index + 1), agent: step.agent, tool: step.tool,
      description: step.description.trim().slice(0, 500),
      acceptance_criteria: step.acceptance_criteria.trim().slice(0, 500),
      risk: step.risk, depends_on: step.depends_on,
      status: "blocked_pending_approval",
    };
  });
  return {
    version: 2, controller: "cloudpilot-central-orchestrator", mode: "model_proposed",
    objective, title: parsed.title.trim().slice(0, 120) || objective.slice(0, 120),
    steps, review: { status: "pending", required: true },
    execution: { enabled: false, reason: "Plan proposal only; owner approval and a separately enabled execution runtime are required." },
  };
}

export async function createOrchestratorPlan(env, db, objective, memoryRows = []) {
  const cleanObjective = String(objective || "").trim().slice(0, MAX_DESCRIPTION);
  if (!cleanObjective) throw new Error("Task objective is required");
  const modelEnabled = env.CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED === "true"
    && env.NVIDIA_NIM_PLANNING_ENABLED === "true";
  if (!modelEnabled) return fallbackPlan(cleanObjective);
  if (!isNvidiaNimFreeEntitlementVerified(env)) return fallbackPlan(cleanObjective, "Model planning is enabled by configuration but current zero-cost entitlement is not verified; inference was not attempted.");
  const memory = memoryRows.slice(0, 8).map((item) =>
    String(item.memory_key).slice(0, 80) + ": " + String(item.memory_value).slice(0, 240)
  ).join("\n");
  const inputData = {
    objective: cleanObjective.slice(0, 2400),
    owner_memory_reference_only: memory,
    constraints: ["Do not execute tools", "Do not bypass approval", "Return a valid JSON plan", "No production actions"],
  };
  // Keep JSON plus system prompt safely below the NVIDIA adapter's 8 KB input ceiling.
  while (new TextEncoder().encode(JSON.stringify(inputData)).byteLength > 6500 && inputData.owner_memory_reference_only) {
    inputData.owner_memory_reference_only = inputData.owner_memory_reference_only.slice(0, -200);
  }
  while (new TextEncoder().encode(JSON.stringify(inputData)).byteLength > 6500 && inputData.objective.length > 500) {
    inputData.objective = inputData.objective.slice(0, -250);
  }
  const input = JSON.stringify(inputData);
  try {
    const completion = await completeNvidiaNim(env, {
      systemPrompt: SYSTEM_PROMPT,
      input,
      maxOutputTokens: 900,
      estimatedCostInr: 0,
    });
    return parseAndValidatePlan(completion.output, cleanObjective);
  } catch (error) {
    // Invalid model output or provider failure never turns into execution.
    return fallbackPlan(cleanObjective, "Model planning failed closed: " + String(error?.message || "unknown error").slice(0, 240));
  }
}

export const ORCHESTRATOR_POLICY = Object.freeze({
  maxSteps: MAX_STEPS,
  allowedAgents: [...AGENTS],
  allowedTools: [...TOOLS],
  executionRequiresApproval: true,
  modelPlanningRequiresVerifiedFreeEntitlement: true,
  modelPlanningRequiresExplicitFlags: true,
});
