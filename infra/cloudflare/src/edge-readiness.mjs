import {
  getModelProviderStatus,
  isModelPlanningEnabled,
  isModelExecutionEnabled,
  isProductionModelEnvironment,
} from "./model-provider.mjs";
import { getNvidiaNimReadiness } from "./nvidia-nim.mjs";
import { getNvidiaProviderRegistryStatus } from "./provider-registry.mjs";

export const REQUIRED_D1_TABLES = [
  "inbound_events", "runtime_heartbeats", "telegram_reply_outbox", "tasks",
  "task_events", "task_runs", "task_run_events", "agent_memory", "task_memory",
  "orchestrator_jobs", "orchestrator_events", "orchestrator_step_runs",
  "orchestrator_step_approvals", "memory_usage_monthly", "memory_compaction_state",
  "memory_archives", "memory_sync_outbox", "control_plane_login_challenges",
  "control_plane_sessions",
];
export const REQUIRED_D1_TASK_COLUMNS = [
  "pipeline_task_id", "approval_id", "pipeline_status", "pipeline_synced_at",
];
export const REQUIRED_D1_OUTBOX_COLUMNS = ["business_connection_id"];

function hasTelegramBindings(env) {
  return typeof env.TELEGRAM_WEBHOOK_SECRET === "string"
    && env.TELEGRAM_WEBHOOK_SECRET.length > 0
    && typeof env.TELEGRAM_BOT_TOKEN === "string"
    && env.TELEGRAM_BOT_TOKEN.length > 0
    && typeof env.TELEGRAM_OWNER_ID === "string"
    && env.TELEGRAM_OWNER_ID.length > 0
    && typeof env.EVENTS?.send === "function"
    && typeof env.DB?.prepare === "function";
}

export async function getNvidiaRuntimeEnabled(db, ownerId) {
  try {
    const row = await db.prepare(
      "SELECT enabled FROM nvidia_runtime_control WHERE owner_id=?",
    ).bind(String(ownerId)).first();
    return Number(row?.enabled || 0) === 1;
  } catch {
    // Missing or unavailable runtime-control schema must never enable inference.
    return false;
  }
}

function notReady() {
  return {
    ok: false,
    service: "cloudpilot-edge",
    ready: false,
    planner: "d1-native",
  };
}

/**
 * Read the D1-native Worker readiness in-process. This is shared by /ready
 * and the authenticated dashboard so the Worker never makes an HTTP request
 * back to its own public hostname to discover its runtime state.
 */
export async function getD1NativeReadiness(env) {
  if (!hasTelegramBindings(env) || env.CLOUDPILOT_PLANNER_MODE !== "d1-native") {
    return notReady();
  }

  try {
    const required = [...REQUIRED_D1_TABLES, "execution_plans", "task_approvals"];
    const placeholders = required.map(() => "?").join(",");
    const tables = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM sqlite_master WHERE type='table' AND name IN (" + placeholders + ")",
    ).bind(...required).first();
    const columns = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM pragma_table_info('tasks') WHERE name IN ('pipeline_task_id','approval_id','pipeline_status','pipeline_synced_at')",
    ).first();
    const outboxColumns = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM pragma_table_info('telegram_reply_outbox') WHERE name IN ('business_connection_id')",
    ).first();

    if (Number(tables?.total) !== required.length
        || Number(columns?.total) !== REQUIRED_D1_TASK_COLUMNS.length
        || Number(outboxColumns?.total) !== REQUIRED_D1_OUTBOX_COLUMNS.length) {
      return notReady();
    }
  } catch {
    return notReady();
  }

  let mem0Health;
  try {
    mem0Health = await env.DB.prepare(
      "SELECT id,scheduled_at FROM runtime_heartbeats WHERE id LIKE 'mem0-health:%' ORDER BY scheduled_at DESC LIMIT 1",
    ).first();
  } catch {
    return notReady();
  }
  const mem0Status = String(mem0Health?.id || "").split(":")[1] || "unknown";
  const checkedAt = mem0Health?.scheduled_at || null;
  const checkedMs = checkedAt ? Date.parse(checkedAt) : 0;
  const mem0Fresh = Number.isFinite(checkedMs)
    && checkedMs > 0
    && Date.now() >= checkedMs
    && Date.now() - checkedMs <= 30 * 60 * 1000;

  const runtime = await getNvidiaRuntimeEnabled(env.DB, env.TELEGRAM_OWNER_ID);
  const providerRegistry = await getNvidiaProviderRegistryStatus(env.DB);
  let inference = isProductionModelEnvironment(env)
    ? await getModelProviderStatus(env, runtime)
    : getNvidiaNimReadiness(env, runtime);

  if (!isProductionModelEnvironment(env)
      && inference.status === "ready"
      && !providerRegistry.eligible_for_development) {
    inference = {
      ...inference,
      status: "disabled",
      reason: providerRegistry.reason || "provider_registry_disabled",
    };
  }

  const inferenceReady = inference.status === "ready";
  const planningEnabled = env.CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED === "true"
    && isModelPlanningEnabled(env);
  const executionEnabled = env.CLOUDPILOT_AGENT_EXECUTION_ENABLED === "true"
    && isModelExecutionEnabled(env);
  const readyForAcceptance = inferenceReady && planningEnabled && executionEnabled && runtime;
  const autonomy = {
    status: readyForAcceptance ? "awaiting_end_to_end_acceptance" : "blocked",
    operational: false,
    ready_for_acceptance: readyForAcceptance,
    inference_ready: inferenceReady,
    planning_enabled: planningEnabled,
    execution_enabled: executionEnabled,
    runtime_enabled: runtime,
    reason: !inferenceReady ? inference.reason
      : !planningEnabled ? "model_planning_flags_disabled"
        : !executionEnabled ? "agent_execution_flags_disabled"
          : !runtime ? "owner_runtime_switch_off"
            : "end_to_end_acceptance_not_verified",
  };

  // Top-level ready means the edge API and D1 intake path are available;
  // it does not claim autonomous execution has passed acceptance.
  return {
    ok: true,
    service: "cloudpilot-edge",
    ready: true,
    planner: "d1-native",
    inference,
    provider_registry: isProductionModelEnvironment(env) ? null : providerRegistry,
    autonomy,
    memory: {
      provider: mem0Fresh && mem0Status === "authenticated" ? "mem0" : "d1-fallback",
      mem0: mem0Fresh ? mem0Status : "stale",
      checked_at: checkedAt,
    },
  };
}
