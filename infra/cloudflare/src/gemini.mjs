import {
  readProviderLimits,
  isProviderBillingAttested,
  reserveProviderUsage,
  settleProviderUsage,
} from "./provider-budget.mjs";

const PROVIDER = "google-gemini";
const PREFIX = "GOOGLE_GEMINI";
const ORIGIN = "https://generativelanguage.googleapis.com";
const KEY = "GOOGLE_GEMINI_API_KEY";

function modelFor(env) {
  return String(env.GOOGLE_GEMINI_MODEL_ID || "").trim();
}
function configured(env) {
  try {
    const model = modelFor(env);
    readProviderLimits(env, PREFIX);
    return typeof env[KEY] === "string" && env[KEY].trim().length >= 16
      && model.length > 0
      && String(env.CLOUDPILOT_MODEL_ID || "") === model
      && typeof env.DB?.prepare === "function";
  } catch { return false; }
}
function eligible(env) {
  return configured(env) && env.CLOUDPILOT_ENV === "production"
    && isProviderBillingAttested(env, PROVIDER);
}

export async function getGeminiStatus(env = {}) {
  const configuredState = configured(env);
  const attested = isProviderBillingAttested(env, PROVIDER);
  let pricingConfigured = false;
  try { readProviderLimits(env, PREFIX); pricingConfigured = true; } catch {}
  return {
    provider: PROVIDER,
    model_id: modelFor(env),
    api_key_present: typeof env[KEY] === "string" && env[KEY].length >= 16,
    configured: configuredState,
    terms_and_billing_attested: attested,
    pricing_configured: pricingConfigured,
    production_eligible: eligible(env),
    credential_storage: "cloudflare_worker_secret",
    reason: !configuredState ? "provider_configuration_incomplete"
      : !pricingConfigured ? "provider_pricing_or_limits_missing"
      : !attested ? "provider_terms_and_billing_attestation_missing" : null,
  };
}

export async function completeGemini(env, request, options = {}) {
  if (!eligible(env)) throw new Error("Google Gemini is not configured and production-eligible; no request was sent");
  if (!request || typeof request.input !== "string" || !request.input.trim()) {
    throw new Error("Google Gemini input must be a non-empty string");
  }
  const model = modelFor(env);
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  const input = systemPrompt + request.input;
  const inputBytes = new TextEncoder().encode(input).byteLength;
  const limits = readProviderLimits(env, PREFIX);
  const maxOutputTokens = request.maxOutputTokens === undefined ? 1024 : Number(request.maxOutputTokens);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > limits.outputTokens) {
    throw new Error("Google Gemini max output tokens exceed the configured limit");
  }
  if (inputBytes < 1 || inputBytes > limits.inputBytes) throw new Error("Google Gemini input exceeds the configured byte limit");
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const reservation = await reserveProviderUsage(env.DB, PROVIDER, inputBytes, maxOutputTokens, limits, now);
  const endpoint = ORIGIN + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
  const payload = {
    contents: [{ role: "user", parts: [{ text: request.input }] }],
    generationConfig: { maxOutputTokens, temperature: 0.2 },
  };
  if (systemPrompt.trim()) payload.systemInstruction = { parts: [{ text: systemPrompt }] };
  const startedAt = Date.now();
  const fetchFn = options.fetch || globalThis.fetch;
  let response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env[KEY], accept: "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(limits.timeoutMs),
    });
  } catch {
    throw new Error("Google Gemini request outcome is ambiguous; quota/spend reservation retained and no retry attempted");
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error("Google Gemini rejected API authentication/account access; no retry attempted");
    if (response.status === 429) throw new Error("Google Gemini rate or provider spend limit reached; no retry attempted");
    throw new Error("Google Gemini API failed (HTTP " + response.status + "); reservation retained and no retry attempted");
  }
  let body;
  try { body = await response.json(); }
  catch { throw new Error("Google Gemini returned invalid JSON; reservation retained and no retry attempted"); }
  const candidate = body?.candidates?.[0];
  const output = Array.isArray(candidate?.content?.parts)
    ? candidate.content.parts.filter((part) => typeof part?.text === "string").map((part) => part.text).join("")
    : "";
  const usageInput = Number(body?.usageMetadata?.promptTokenCount);
  const usageOutput = Number(body?.usageMetadata?.candidatesTokenCount || 0)
    + Number(body?.usageMetadata?.thoughtsTokenCount || 0);
  if (!output.trim() || !Number.isSafeInteger(usageInput) || usageInput < 0
      || !Number.isSafeInteger(usageOutput) || usageOutput < 0 || usageOutput > maxOutputTokens) {
    throw new Error("Google Gemini response failed text or verifiable usage validation; reservation retained");
  }
  const usage = await settleProviderUsage(env.DB, reservation, usageInput, usageOutput, limits, now);
  return {
    output, provider: PROVIDER, model,
    latencyMs: Date.now() - startedAt,
    usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros: usage.costMicros },
  };
}

export const geminiAdapter = Object.freeze({
  isConfigured: configured,
  isProductionEligible: eligible,
  complete: completeGemini,
  getStatus: getGeminiStatus,
});
