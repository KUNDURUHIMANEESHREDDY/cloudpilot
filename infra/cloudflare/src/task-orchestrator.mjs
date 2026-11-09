import { completeNvidiaNim, isNvidiaNimFreeEntitlementVerified } from "./nvidia-nim.mjs";

const SYSTEM_PROMPT = [
  "You are CloudPilot, a careful task-planning assistant.",
  "Convert the user's task into a concise, actionable draft plan.",
  "Do not claim to have executed actions, accessed accounts, or changed systems.",
  "Do not include secrets. Highlight missing information and risks.",
  "Return a short plain-text plan with numbered steps and a final 'Approval required' line.",
].join("\n");

export function isNvidiaNimExecutionReady(env) {
  return env.NVIDIA_NIM_EXECUTION_ENABLED === "true"
    && isNvidiaNimFreeEntitlementVerified(env)
    && typeof env.NVIDIA_NIM_API_KEY === "string"
    && env.NVIDIA_NIM_API_KEY.trim().length > 0
    && typeof env.NVIDIA_NIM_MODEL === "string"
    && env.NVIDIA_NIM_MODEL.trim().length > 0;
}

function draftPlanReply(taskId, planId, content) {
  return "Draft plan ready\nTask ID: " + taskId + "\nPlan ID: " + planId
    + "\n\n" + content
    + "\n\nApproval required: this is a saved draft only. CloudPilot has not executed any steps.";
}

/**
 * Read a previously persisted plan before attempting another provider call.
 * Telegram queue delivery is at-least-once: a sendMessage failure can replay
 * the same update after planning already succeeded. Reuse the durable result
 * instead of replacing it with an "already claimed" response or spending quota.
 */
async function readStoredPlan(env, taskId) {
  const row = await env.DB.prepare(
    "SELECT id, plan_json FROM execution_plans WHERE task_id = ? ORDER BY plan_version DESC LIMIT 1"
  ).bind(taskId).first();
  if (!row) return null;

  let plan;
  try {
    plan = typeof row.plan_json === "string" ? JSON.parse(row.plan_json) : row.plan_json;
  } catch {
    return {
      state: "failed",
      reply: "A stored draft plan exists but could not be read safely. No duplicate inference was sent. Task ID: " + taskId,
    };
  }
  if (!plan || typeof plan.content !== "string" || !plan.content.trim()) {
    return {
      state: "failed",
      reply: "A stored draft plan exists but has no readable content. No duplicate inference was sent. Task ID: " + taskId,
    };
  }

  return {
    state: "succeeded",
    reply: draftPlanReply(taskId, typeof row.id === "string" ? row.id : "plan-" + taskId, plan.content),
  };
}

/**
 * Generate and persist a draft plan only. This module never executes tools,
 * external actions, deployments, or follow-on task steps.
 */
export async function createTaskPlan(env, { taskId, description }) {
  if (!isNvidiaNimExecutionReady(env)) {
    return {
      state: "awaiting_provider",
      reply: "Task saved\nID: " + taskId
        + "\nStatus: awaiting_provider"
        + "\n\nAI planning is connected but paused. NVIDIA model configuration, explicit enablement, and current zero-cost entitlement verification are all required before inference. No paid fallback is configured.",
    };
  }

  const storedPlan = await readStoredPlan(env, taskId);
  if (storedPlan) return storedPlan;

  const now = new Date().toISOString();
  const runId = "run-" + taskId;
  const claimed = await env.DB.prepare(
    "UPDATE task_runs SET state='running',attempt_count=attempt_count+1,started_at=?,updated_at=? WHERE id=? AND state='awaiting_provider' AND attempt_count<max_attempts RETURNING id"
  ).bind(now, now, runId).first();
  if (!claimed) {
    // A concurrent attempt may have persisted the plan between the first read
    // and the atomic claim. Check again before reporting an in-progress state.
    const completedPlan = await readStoredPlan(env, taskId);
    if (completedPlan) return completedPlan;

    const existingRun = await env.DB.prepare(
      "SELECT state, last_error FROM task_runs WHERE id = ?"
    ).bind(runId).first();
    if (existingRun?.state === "failed") {
      const reason = typeof existingRun.last_error === "string" ? existingRun.last_error.slice(0, 300) : "No error detail recorded";
      return {
        state: "failed",
        reply: "Task planning previously failed. No automatic retry or duplicate inference was attempted.\nTask ID: " + taskId + "\nReason: " + reason,
      };
    }
    if (existingRun?.state === "succeeded") {
      return {
        state: "failed",
        reply: "The task run is marked succeeded but its draft plan is unavailable. No duplicate inference was attempted. Task ID: " + taskId,
      };
    }
    return {
      state: "already_claimed",
      reply: "Task " + taskId + " is already being processed. No duplicate inference was sent.",
    };
  }

  try {
    const completion = await completeNvidiaNim(env, {
      systemPrompt: SYSTEM_PROMPT,
      input: description,
      maxOutputTokens: 600,
      estimatedCostInr: 0,
    });
    const completedAt = new Date().toISOString();
    const planId = "plan-" + taskId;
    const plan = {
      version: 1,
      kind: "draft_execution_plan",
      requiresApproval: true,
      content: completion.output,
      provider: completion.provider,
      model: completion.model,
      usage: completion.usage,
      createdAt: completedAt,
    };
    await env.DB.prepare(
      "INSERT OR IGNORE INTO execution_plans (id,task_id,plan_version,provider,model,status,plan_json,created_at,updated_at) VALUES (?,?,1,?,?,'draft',?,?,?)"
    ).bind(planId, taskId, completion.provider, completion.model, JSON.stringify(plan), completedAt, completedAt).run();
    await env.DB.prepare(
      "UPDATE task_runs SET state='succeeded',completed_at=?,updated_at=?,last_error=NULL WHERE id=? AND state='running'"
    ).bind(completedAt, completedAt, runId).run();
    await env.DB.prepare(
      "INSERT INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)"
    ).bind(runId, "plan.drafted", "AI generated a draft plan; no task actions were executed. Explicit owner approval is required.", completedAt).run();
    return {
      state: "succeeded",
      reply: draftPlanReply(taskId, planId, completion.output),
    };
  } catch (error) {
    const failedAt = new Date().toISOString();
    const safeError = String(error?.message || "NVIDIA NIM planning failed").slice(0, 300);
    await env.DB.prepare(
      "UPDATE task_runs SET state='failed',last_error=?,updated_at=?,completed_at=? WHERE id=? AND state='running'"
    ).bind(safeError, failedAt, failedAt, runId).run();
    await env.DB.prepare(
      "INSERT INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)"
    ).bind(runId, "plan.failed", safeError, failedAt).run();
    return {
      state: "failed",
      reply: "Task saved, but AI planning failed safely.\nTask ID: " + taskId
        + "\nReason: " + safeError
        + "\nNo automatic retry, paid fallback, or task action was attempted.",
    };
  }
}
