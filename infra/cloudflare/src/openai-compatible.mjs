import { validateCustomModelEndpoint } from "./model-provider-catalog.mjs";
import {
  readProviderLimits,
  isProviderBillingAttested,
  providerAttestationName,
  providerAttestationValue,
  reserveProviderUsage,
  settleProviderUsage,
} from "./provider-budget.mjs";

const DEFINITIONS = Object.freeze({
  openai: { prefix: "OPENAI", origin: "https://api.openai.com/v1", key: "OPENAI_API_KEY" },
  openrouter: { prefix: "OPENROUTER", origin: "https://openrouter.ai/api/v1", key: "OPENROUTER_API_KEY" },
  "custom-openai-compatible": {
    prefix: "CUSTOM_OPENAI_COMPATIBLE",
    origin: null,
    key: "CUSTOM_OPENAI_COMPATIBLE_API_KEY",
  },
});

function definition(provider) {
  const value = DEFINITIONS[provider];
  if (!value) throw new Error("Unsupported OpenAI-compatible provider");
  return value;
}
function modelFor(env, config) {
  return String(env[config.prefix + "_MODEL_ID"] || "").trim();
}
function endpointFor(env, provider, config) {
  if (provider !== "custom-openai-compatible") return config.origin;
  const endpoint = validateCustomModelEndpoint(env[config.prefix + "_BASE_URL"]);
  const allowed = String(env[config.prefix + "_ALLOWED_HOSTS"] || "")
    .split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const host = new URL(endpoint).hostname.toLowerCase();
  if (!allowed.includes(host)) throw new Error("Custom provider endpoint host is not in the explicit owner allowlist");
  return endpoint;
}
function isConfigured(env, provider) {
  try {
    const config = definition(provider);
    const model = modelFor(env, config);
    endpointFor(env, provider, config);
    readProviderLimits(env, config.prefix);
    return typeof env[config.key] === "string" && env[config.key].trim().length >= 16
      && model.length > 0
      && String(env.CLOUDPILOT_MODEL_ID || "") === model
      && typeof env.DB?.prepare === "function";
  } catch { return false; }
}
function isProductionEligible(env, provider) {
  try {
    const config = definition(provider);
    return isConfigured(env, provider) && isProviderBillingAttested(env, provider)
      && env.CLOUDPILOT_ENV === "production"
      && env[providerAttestationName(provider)] === providerAttestationValue(provider);
  } catch { return false; }
}

export function createOpenAICompatibleAdapter(provider) {
  const config = definition(provider);
  return Object.freeze({
    isConfigured: (env) => isConfigured(env, provider),
    isProductionEligible: (env) => isProductionEligible(env, provider),
    getStatus: async (env) => {
      const configured = isConfigured(env, provider);
      const attested = isProviderBillingAttested(env, provider);
      let limitsValid = false;
      try { readProviderLimits(env, config.prefix); limitsValid = true; } catch {}
      return {
        provider,
        model_id: modelFor(env, config),
        api_key_present: typeof env[config.key] === "string" && env[config.key].length >= 16,
        configured,
        terms_and_billing_attested: attested,
        pricing_configured: limitsValid,
        production_eligible: isProductionEligible(env, provider),
        credential_storage: "cloudflare_worker_secret",
        reason: !configured ? "provider_configuration_incomplete"
          : !limitsValid ? "provider_pricing_or_limits_missing"
          : !attested ? "provider_terms_and_billing_attestation_missing" : null,
      };
    },
    complete: async (env, request, options = {}) => completeOpenAICompatible(env, request, options, provider),
  });
}

export async function completeOpenAICompatible(env, request, options = {}, provider = "openai") {
  const config = definition(provider);
  if (!isProductionEligible(env, provider)) {
    throw new Error(provider + " is not configured and production-eligible; no request was sent");
  }
  if (!request || typeof request.input !== "string" || !request.input.trim()) {
    throw new Error("Provider input must be a non-empty string");
  }
  const model = modelFor(env, config);
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  const input = systemPrompt + request.input;
  const inputBytes = new TextEncoder().encode(input).byteLength;
  const limits = readProviderLimits(env, config.prefix);
  const maxOutputTokens = request.maxOutputTokens === undefined ? 1024 : Number(request.maxOutputTokens);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > limits.outputTokens) {
    throw new Error("Provider max output tokens exceed the configured limit");
  }
  if (inputBytes < 1 || inputBytes > limits.inputBytes) throw new Error("Provider input exceeds the configured byte limit");
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const reservation = await reserveProviderUsage(env.DB, provider, inputBytes, maxOutputTokens, limits, now);
  const endpoint = endpointFor(env, provider, config) + "/chat/completions";
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer " + env[config.key],
    accept: "application/json",
  };
  if (provider === "openrouter") {
    if (env.OPENROUTER_HTTP_REFERER) headers["HTTP-Referer"] = String(env.OPENROUTER_HTTP_REFERER).slice(0, 200);
    headers["X-Title"] = "CloudPilot";
  }
  const startedAt = Date.now();
  const fetchFn = options.fetch || globalThis.fetch;
  let response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [
          ...(systemPrompt.trim() ? [{ role: "system", content: systemPrompt }] : []),
          { role: "user", content: request.input },
        ],
        max_tokens: maxOutputTokens,
        stream: false,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(limits.timeoutMs),
    });
  } catch {
    throw new Error(provider + " request outcome is ambiguous; quota/spend reservation retained and no retry attempted");
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error(provider + " rejected API authentication/account access; no retry attempted");
    if (response.status === 429) throw new Error(provider + " rate or provider spend limit reached; no retry attempted");
    throw new Error(provider + " Chat Completions API failed (HTTP " + response.status + "); reservation retained and no retry attempted");
  }
  let body;
  try { body = await response.json(); }
  catch { throw new Error(provider + " returned invalid JSON; reservation retained and no retry attempted"); }
  const choice = body?.choices?.[0];
  const output = choice?.message?.content;
  const usageInput = Number(body?.usage?.prompt_tokens);
  const usageOutput = Number(body?.usage?.completion_tokens);
  if (body?.model !== model || typeof output !== "string" || !output.trim()
      || !Number.isSafeInteger(usageInput) || usageInput < 0
      || !Number.isSafeInteger(usageOutput) || usageOutput < 0 || usageOutput > maxOutputTokens) {
    throw new Error(provider + " response failed model, text, or usage validation; reservation retained");
  }
  const usage = await settleProviderUsage(env.DB, reservation, usageInput, usageOutput, limits, now);
  return {
    output, provider, model, latencyMs: Date.now() - startedAt,
    usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros: usage.costMicros },
  };
}

export const openAIAdapter = createOpenAICompatibleAdapter("openai");
export const openRouterAdapter = createOpenAICompatibleAdapter("openrouter");
export const customOpenAICompatibleAdapter = createOpenAICompatibleAdapter("custom-openai-compatible");
