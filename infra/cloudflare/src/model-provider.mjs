import {
  completeNvidiaNim,
  isNvidiaNimConfigured,
  getNvidiaNimReadiness,
} from "./nvidia-nim.mjs";
import { getNvidiaProviderRegistryStatus } from "./provider-registry.mjs";
import {
  CLOUDFLARE_WORKERS_AI_PROVIDER,
  CLOUDFLARE_WORKERS_AI_MODEL,
  completeCloudflareWorkersAI,
  isCloudflareWorkersAIConfigured,
  verifyCloudflareWorkersAIFreePlan,
  getCloudflareWorkersAIProviderStatus,
} from "./cloudflare-workers-ai.mjs";

export function isProductionModelEnvironment(env = {}) {
  return String(env.CLOUDPILOT_ENV || "").trim().toLowerCase() === "production";
}

export function isModelProviderConfigured(env = {}) {
  return isProductionModelEnvironment(env)
    ? isCloudflareWorkersAIConfigured(env)
    : isNvidiaNimConfigured(env);
}

export function isModelPlanningEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_WORKERS_AI_PLANNING_ENABLED === "true"
    : env.NVIDIA_NIM_PLANNING_ENABLED === "true";
}

export function isModelExecutionEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_WORKERS_AI_EXECUTION_ENABLED === "true"
    : env.NVIDIA_NIM_EXECUTION_ENABLED === "true";
}

export function isModelChatEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_WORKERS_AI_CHAT_ENABLED === "true"
    : env.NVIDIA_NIM_EXECUTION_ENABLED === "true";
}

export async function completeModel(env, request, options = {}) {
  return isProductionModelEnvironment(env)
    ? completeCloudflareWorkersAI(env, request, options)
    : completeNvidiaNim(env, request, options);
}

export async function verifyProductionModelProvider(env, now = new Date()) {
  if (!isProductionModelEnvironment(env)) {
    return { ok: false, reason: "Production provider verification is available only in production." };
  }
  return verifyCloudflareWorkersAIFreePlan(env, now);
}

export async function getModelProviderStatus(env = {}, runtimeEnabled = false) {
  if (isProductionModelEnvironment(env)) {
    const status = await getCloudflareWorkersAIProviderStatus(env, runtimeEnabled);
    return {
      ...status,
      planning_enabled: isModelPlanningEnabled(env),
      execution_enabled: isModelExecutionEnabled(env),
      chat_enabled: isModelChatEnabled(env),
    };
  }
  const readiness = getNvidiaNimReadiness(env, runtimeEnabled);
  const registry = await getNvidiaProviderRegistryStatus(env.DB);
  const enabled = readiness.status === "ready" && registry.eligible_for_development;
  return {
    status: enabled ? "ready" : "disabled",
    provider: "nvidia-nim",
    model_id: String(env.NVIDIA_NIM_MODEL || ""),
    enabled: registry.enabled,
    production_eligible: false,
    zero_cost_verified: readiness.zero_cost_verified === true,
    runtime_enabled: Boolean(runtimeEnabled),
    planning_enabled: isModelPlanningEnabled(env),
    execution_enabled: isModelExecutionEnabled(env),
    chat_enabled: isModelChatEnabled(env),
    reason: enabled ? null : readiness.reason || registry.reason || "provider_not_ready",
  };
}

export const MODEL_PROVIDER_IDS = Object.freeze({
  production: CLOUDFLARE_WORKERS_AI_PROVIDER,
  productionModel: CLOUDFLARE_WORKERS_AI_MODEL,
  development: "nvidia-nim",
});
