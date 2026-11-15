import { recordProviderUsage } from "./provider-budget.mjs";

const PROVIDER = "anthropic";
const MODEL = "claude-sonnet-5-5";
const API_ORIGIN = "https://api.anthropic.com";
const API_VERSION = "2026-10-21";
const TERMS_ATTESTATION = "ANTHROPIC_COMMERCIAL_PRODUCTION_CONFIRMED_V1";
const INPUT_MICRO_USD_PER_TOKEN = 2;
const OUTPUT_MICRO_USD_PER_TOKEN = 10;

function limit(env, name, fallback, maximum) {
  const value = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(name + " must be between 1 and " + maximum);
  }
  return value;
}
export function getAnthropicLimits(env = {}) {
  return {
    inputBytes: limit(env, "ANTHROPIC_MAX_INPUT_BYTES", 16000, 32000),
    outputTokens: limit(env, "ANTHROPIC_MAX_OUTPUT_TOKENS", 4096, 4096),
    timeoutMs: limit(env, "ANTHROPIC_TIMEOUT_MS", 30000, 60000),
  };
}
function modelFrom(env = {}) {
  return String(env.CLOUDPILOT_MODEL_ID || env.ANTHROPIC_MODEL_ID || "").trim();
}
export function isAnthropicConfigured(env = {}) {
  return String(env.CLOUDPILOT_ENV || "").trim().toLowerCase() === "production"
    && typeof env.ANTHROPIC_API_KEY === "string"
    && env.ANTHROPIC_API_KEY.trim().length >= 20
    && modelFrom(env) === MODEL
    && String(env.ANTHROPIC_MODEL_ID || MODEL).trim() === MODEL
    && typeof env.DB?.prepare === "function";
}
export function isAnthropicProductionEligible(env = {}) {
  return isAnthropicConfigured(env)
    && env.ANTHROPIC_BILLING_AND_TERMS_ATTESTED === TERMS_ATTESTATION;
}
const monthKey = (date) => date.toISOString().slice(0, 7);
const dayKey = (date) => date.toISOString().slice(0, 10);
const providerKey = PROVIDER + ":" + MODEL;
function billedCostMicros(inputTokens, outputTokens) {
  return inputTokens * INPUT_MICRO_USD_PER_TOKEN + outputTokens * OUTPUT_MICRO_USD_PER_TOKEN;
}

export async function getAnthropicStatus(env = {}) {
  const configured = isAnthropicConfigured(env);
  const attested = env.ANTHROPIC_BILLING_AND_TERMS_ATTESTED === TERMS_ATTESTATION;
  const now = new Date();
  let monthRow = null;
  let dayRow = null;
  let ledgerAvailable = false;
  try {
    monthRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(request_count),0) AS requests, COALESCE(SUM(cost_micros),0) AS cost FROM inference_usage_events WHERE usage_month=? AND provider IN (?, ?)"
    ).bind(monthKey(now), PROVIDER, providerKey).first();
    dayRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(request_count),0) AS requests, COALESCE(SUM(token_count),0) AS tokens FROM inference_usage_events WHERE usage_date=? AND provider=?"
    ).bind(dayKey(now), providerKey).first();
    ledgerAvailable = true;
  } catch { ledgerAvailable = false; }

  const monthlyRequests = Number(monthRow?.requests || 0);
  const monthlyMicros = Number(monthRow?.cost || 0);
  let reason = null;
  if (!configured) reason = !env.ANTHROPIC_API_KEY ? "anthropic_api_key_missing"
    : modelFrom(env) !== MODEL ? "anthropic_model_not_allowed" : "anthropic_provider_configuration_incomplete";
  else if (!attested) reason = "anthropic_terms_and_billing_attestation_missing";
  else if (!ledgerAvailable) reason = "anthropic_usage_ledger_unavailable";
  const ready = configured && attested && ledgerAvailable && reason === null;
  return {
    status: ready ? "ready" : "disabled",
    provider: PROVIDER,
    model_id: MODEL,
    enabled: ready,
    production_eligible: ready,
    billing_mode: "anthropic_api_commercial",
    api_key_present: typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.length >= 20,
    terms_and_billing_attested: attested,
    budget_mode: "unlimited",
    usage_ledger_available: ledgerAvailable,
    monthly_budget_usd: null,
    monthly_reserved_and_used_usd: Number((monthlyMicros / 1000000).toFixed(6)),
    monthly_requests_reserved_and_used: monthlyRequests,
    monthly_request_limit: null,
    daily_requests_reserved_and_used: Number(dayRow?.requests || 0),
    daily_request_limit: null,
    daily_tokens_reserved_and_used: Number(dayRow?.tokens || 0),
    daily_token_limit: null,
    reason,
  };
}

export async function completeAnthropic(env, request, options = {}) {
  if (!isAnthropicProductionEligible(env)) {
    throw new Error("Anthropic production API is not configured; API key, Commercial Terms and billing attestation are required");
  }
  if (!request || typeof request !== "object" || typeof request.input !== "string" || !request.input.trim()) {
    throw new Error("Anthropic input must be a non-empty string");
  }
  const model = modelFrom(env);
  if (model !== MODEL) throw new Error("Anthropic model is not on the approved CloudPilot allowlist");
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  const input = systemPrompt + request.input;
  const inputBytes = new TextEncoder().encode(input).byteLength;
  const limits = getAnthropicLimits(env);
  const maxOutputTokens = request.maxOutputTokens === undefined ? 1024 : Number(request.maxOutputTokens);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > limits.outputTokens) {
    throw new Error("Anthropic max output tokens must be between 1 and " + limits.outputTokens);
  }
  if (inputBytes < 1 || inputBytes > limits.inputBytes) {
    throw new Error("Anthropic input exceeds the configured byte limit of " + limits.inputBytes);
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const payload = { model, max_tokens: maxOutputTokens, messages: [{ role: "user", content: request.input }] };
  if (systemPrompt.trim()) payload.system = systemPrompt;
  const startedAt = Date.now();
  const fetchFn = options.fetch || globalThis.fetch;
  let response;
  try {
    response = await fetchFn(API_ORIGIN + "/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": API_VERSION,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(limits.timeoutMs),
    });
  } catch { throw new Error("Anthropic request outcome is ambiguous; no retry attempted"); }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("Anthropic rejected API authentication or account access (HTTP " + response.status + "); no retry attempted");
    }
    if (response.status === 429) {
      throw new Error("Anthropic provider rate limit or account spend restriction returned HTTP 429; no retry attempted");
    }
    throw new Error("Anthropic Messages API failed (HTTP " + response.status + "); no retry attempted");
  }
  let body;
  try { body = await response.json(); }
  catch { throw new Error("Anthropic returned a non-JSON response; no retry attempted"); }
  if (body?.type !== "message" || body.model !== model || !Array.isArray(body.content)) {
    throw new Error("Anthropic response failed message/model validation");
  }
  const output = body.content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("");
  const inputTokens = Number(body.usage?.input_tokens);
  const outputTokens = Number(body.usage?.output_tokens);
  if (!output.trim() || !Number.isSafeInteger(inputTokens) || inputTokens < 0
      || !Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > maxOutputTokens) {
    throw new Error("Anthropic response omitted valid text or verifiable token usage");
  }
  const actualCost = billedCostMicros(inputTokens, outputTokens);
  await recordProviderUsage(env.DB, providerKey, inputTokens, outputTokens, actualCost, now);
  return {
    output, provider: PROVIDER, model,
    latencyMs: Date.now() - startedAt,
    usage: { inputTokens, outputTokens, costMicros: actualCost },
  };
}

export const anthropicAdapter = Object.freeze({
  isConfigured: isAnthropicConfigured,
  isProductionEligible: isAnthropicProductionEligible,
  complete: completeAnthropic,
  getStatus: getAnthropicStatus,
  verify: async (env) => {
    const status = await getAnthropicStatus(env);
    return { ok: status.status === "ready", provider: PROVIDER, model: MODEL, reason: status.reason };
  },
});
export const ANTHROPIC_MODEL = MODEL;
export const ANTHROPIC_API_VERSION = API_VERSION;
