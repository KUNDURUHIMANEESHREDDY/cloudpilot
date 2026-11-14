import {
  completeNvidiaNim,
  isNvidiaNimConfigured,
  getNvidiaNimReadiness,
} from "./nvidia-nim.mjs";
import { getNvidiaProviderRegistryStatus } from "./provider-registry.mjs";
import { anthropicAdapter } from "./anthropic.mjs";
import { assertRegisteredModelProvider, normalizeModelProviderId, MODEL_PROVIDER_CATALOG } from "./model-provider-catalog.mjs";
import { openAIAdapter, openRouterAdapter, customOpenAICompatibleAdapter } from "./openai-compatible.mjs";
import { geminiAdapter } from "./gemini.mjs";

const NVIDIA_NIM = "nvidia-nim";
const externalAdapters = new Map();

export function isProductionModelEnvironment(env = {}) {
  return String(env.CLOUDPILOT_ENV || "").trim().toLowerCase() === "production";
}

/**
 * Register an external model provider adapter.
 * Production adapters must independently verify production entitlement,
 * validate endpoints/authentication, and enforce their own billing controls.
 * Cloudflare-hosted model adapters are deliberately barred.
 */
export function registerModelProviderAdapter(providerId, adapter) {
  const id = normalizeModelProviderId(providerId);
  assertRegisteredModelProvider(id);
  if (!adapter || typeof adapter.complete !== "function"
      || typeof adapter.isConfigured !== "function"
      || typeof adapter.isProductionEligible !== "function") {
    throw new Error("Model provider adapter must implement complete(), isConfigured(), and isProductionEligible()");
  }
  if (externalAdapters.has(id)) throw new Error("Model provider adapter is already registered: " + id);
  externalAdapters.set(id, adapter);
  return id;
}

export function getRegisteredModelProviderCatalog() {
  return MODEL_PROVIDER_CATALOG.map((provider) => ({
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    endpoint: provider.endpoint,
    endpoint_mode: provider.endpointMode,
    credential_binding: provider.credentialBinding,
    adapter_registered: provider.id === NVIDIA_NIM || externalAdapters.has(provider.id),
    adapter_status: provider.id === NVIDIA_NIM || externalAdapters.has(provider.id) ? "registered" : "catalog_only",
    production_eligible_by_default: false,
    production_restriction: provider.productionRestriction || null,
  }));
}

function selectedProductionAdapter(env = {}) {
  const id = String(env.CLOUDPILOT_MODEL_PROVIDER || "").trim().toLowerCase();
  return id ? externalAdapters.get(id) || null : null;
}

export function isModelProviderConfigured(env = {}) {
  if (isProductionModelEnvironment(env)) {
    const adapter = selectedProductionAdapter(env);
    try {
      return Boolean(adapter && adapter.isConfigured(env) && adapter.isProductionEligible(env));
    } catch {
      return false;
    }
  }
  return isNvidiaNimConfigured(env);
}

export function isModelPlanningEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_MODEL_PLANNING_ENABLED === "true"
    : env.NVIDIA_NIM_PLANNING_ENABLED === "true";
}

export function isModelExecutionEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_MODEL_EXECUTION_ENABLED === "true"
    : env.NVIDIA_NIM_EXECUTION_ENABLED === "true";
}

export function isModelChatEnabled(env = {}) {
  return isProductionModelEnvironment(env)
    ? env.CLOUDPILOT_MODEL_CHAT_ENABLED === "true"
    : env.NVIDIA_NIM_EXECUTION_ENABLED === "true";
}

export async function completeModel(env, request, options = {}) {
  if (isProductionModelEnvironment(env)) {
    const adapter = selectedProductionAdapter(env);
    if (!adapter || !isModelProviderConfigured(env)) {
      throw new Error("No configured, production-eligible external model provider is registered");
    }
    return adapter.complete(env, request, options);
  }
  return completeNvidiaNim(env, request, options);
}

export async function verifyProductionModelProvider(env, now = new Date()) {
  if (!isProductionModelEnvironment(env)) {
    return { ok: false, reason: "Production provider verification is available only in production." };
  }
  const provider = String(env.CLOUDPILOT_MODEL_PROVIDER || "").trim().toLowerCase();
  const adapter = selectedProductionAdapter(env);
  if (!adapter) return { ok: false, reason: "No external production model provider adapter is registered." };
  try {
    if (typeof adapter.verify === "function") return adapter.verify(env, now);
    const ok = Boolean(adapter.isConfigured(env) && adapter.isProductionEligible(env));
    return ok
      ? { ok: true, provider }
      : { ok: false, reason: "The selected external provider is not production-eligible or configured." };
  } catch {
    return { ok: false, reason: "External provider eligibility verification failed." };
  }
}

export async function getModelProviderStatus(env = {}, runtimeEnabled = false) {
  if (isProductionModelEnvironment(env)) {
    const provider = String(env.CLOUDPILOT_MODEL_PROVIDER || "").trim().toLowerCase();
    const adapter = selectedProductionAdapter(env);
    let configured = false;
    let details = {};
    try {
      configured = Boolean(adapter && adapter.isConfigured(env) && adapter.isProductionEligible(env));
      if (adapter && typeof adapter.getStatus === "function") details = await adapter.getStatus(env);
    } catch {
      configured = false;
    }
    return {
      status: configured ? "ready" : "disabled",
      provider: provider || "unconfigured",
      model_id: String(env.CLOUDPILOT_MODEL_ID || ""),
      environment: "production",
      enabled: configured,
      production_eligible: configured,
      runtime_enabled: Boolean(runtimeEnabled),
      planning_enabled: isModelPlanningEnabled(env),
      execution_enabled: isModelExecutionEnabled(env),
      chat_enabled: isModelChatEnabled(env),
      reason: configured ? null : !provider ? "no_configured_production_external_provider" : provider === NVIDIA_NIM ? "production_entitlement_unverified" : "external_provider_not_configured_or_production_eligible",
      ...details,
      catalog: getRegisteredModelProviderCatalog(),
    };
  }

  const readiness = getNvidiaNimReadiness(env, runtimeEnabled);
  const registry = await getNvidiaProviderRegistryStatus(env.DB);
  const enabled = readiness.status === "ready" && registry.eligible_for_development;
  return {
    status: enabled ? "ready" : "disabled",
    provider: NVIDIA_NIM,
    model_id: String(env.NVIDIA_NIM_MODEL || ""),
    environment: "development",
    enabled: registry.enabled,
    production_eligible: false,
    zero_cost_verified: readiness.zero_cost_verified === true,
    runtime_enabled: Boolean(runtimeEnabled),
    planning_enabled: isModelPlanningEnabled(env),
    execution_enabled: isModelExecutionEnabled(env),
    chat_enabled: isModelChatEnabled(env),
    reason: enabled ? null : readiness.reason || registry.reason || "provider_not_ready",
    catalog: getRegisteredModelProviderCatalog(),
  };
}

// Anthropic is the selected production adapter. It remains fail-closed until the
// protected API key and explicit Console terms/billing attestation are present.
registerModelProviderAdapter("anthropic", anthropicAdapter);
registerModelProviderAdapter("openai", openAIAdapter);
registerModelProviderAdapter("google-gemini", geminiAdapter);
registerModelProviderAdapter("openrouter", openRouterAdapter);
registerModelProviderAdapter("custom-openai-compatible", customOpenAICompatibleAdapter);

export { MODEL_PROVIDER_CATALOG };

export const MODEL_PROVIDER_IDS = Object.freeze({
  development: NVIDIA_NIM,
  production: "anthropic",
});
