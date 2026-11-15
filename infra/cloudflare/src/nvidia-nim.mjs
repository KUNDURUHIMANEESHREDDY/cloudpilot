import { assertNvidiaProviderRegisteredForDevelopment } from "./provider-registry.mjs";
import { recordProviderUsage } from "./provider-budget.mjs";

const PROVIDER = "nvidia-nim";
// NVIDIA Developer Program inference is restricted to private development/testing.
// Production inference remains blocked until a separately approved production entitlement exists.
const MAX_INPUT_BYTES = 8000;
const MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 120000;

export function getNvidiaNimLimits() {
  return {
    maxInputBytes: MAX_INPUT_BYTES,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    maxTimeoutMs: MAX_TIMEOUT_MS,
  };
}
const VERIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function isFreshAttestation(raw, now = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const verifiedAt = Date.parse(raw);
  return Number.isFinite(verifiedAt)
    && verifiedAt <= now + 5 * 60 * 1000
    && now - verifiedAt <= VERIFICATION_MAX_AGE_MS;
}

export function isNvidiaNimDeveloperAccessConfirmed(env, now = Date.now()) {
  // CloudPilot is a private development/testing project. NVIDIA Developer Program
  // access is sufficient here; this is not a production/customer entitlement.
  return isFreshAttestation(env.NVIDIA_NIM_ACCESS_VERIFIED_AT, now);
}

const APPROVED_MODELS = Object.freeze(["stepfun-ai/step-5-preview"]);

export function getNvidiaNimModels(env) {
  const primary = typeof env.NVIDIA_NIM_MODEL === "string" ? env.NVIDIA_NIM_MODEL.trim() : "";
  const fallback = typeof env.NVIDIA_NIM_FALLBACK_MODELS === "string"
    ? env.NVIDIA_NIM_FALLBACK_MODELS.split(",").map(value => value.trim()).filter(Boolean)
    : [];
  if (primary !== "stepfun-ai/step-5-preview" || !APPROVED_MODELS.includes(primary) || fallback.length > 0) {
    throw new Error("CloudPilot is locked to NVIDIA NIM stepfun-ai/step-5-preview; alternate models and fallbacks are disabled");
  }
  return [primary];
}

function isProductionEnvironment(env) {
  return String(env?.CLOUDPILOT_ENV || "").trim().toLowerCase() === "production";
}

export function getNvidiaNimReadiness(env, runtimeEnabled = false, now = Date.now()) {
  if (isProductionEnvironment(env)) {
    return {
      status: "disabled",
      configured: false,
      runtime_enabled: Boolean(runtimeEnabled),
      developer_access_verified: isNvidiaNimDeveloperAccessConfirmed(env, now),
      production_eligible: false,
      billing_mode: "developer_program_preview_not_production_eligible",
      models: [],
      reason: "production_entitlement_unverified",
    };
  }
  const developerAccess = isNvidiaNimDeveloperAccessConfirmed(env, now);
  const configured = isNvidiaNimConfigured(env, now);
  const flagsEnabled = env.NVIDIA_NIM_EXECUTION_ENABLED === "true"
    || env.NVIDIA_NIM_PLANNING_ENABLED === "true";
  let reason = null;
  if (!developerAccess) reason = "developer_access_unverified";
  else if (!configured) reason = "provider_configuration_incomplete";
  else if (!flagsEnabled) reason = "feature_flags_disabled";
  else if (!runtimeEnabled) reason = "runtime_disabled";
  return {
    status: reason ? "disabled" : "ready",
    configured,
    runtime_enabled: Boolean(runtimeEnabled),
    developer_access_verified: developerAccess,
    billing_mode: "nvidia_developer_program_preview",
    models: configured ? getNvidiaNimModels(env) : [],
    reason
  };
}

function validateConfig(env, now = Date.now()) {
  if (isProductionEnvironment(env)) {
    throw new Error("NVIDIA NIM Developer Program preview access is not production-eligible; production requires a separately licensed NVIDIA deployment or another approved production entitlement");
  }
  if (!isNvidiaNimDeveloperAccessConfirmed(env, now)) {
    throw new Error("NVIDIA NIM disabled: fresh NVIDIA Developer Program access verification is required");
  }
  
  if (typeof env.NVIDIA_NIM_API_KEY !== "string" || !env.NVIDIA_NIM_API_KEY.trim()) {
    throw new Error("NVIDIA NIM disabled: Worker secret NVIDIA_NIM_API_KEY is missing");
  }
  if (typeof env.NVIDIA_NIM_MODEL !== "string" || !env.NVIDIA_NIM_MODEL.trim()) {
    throw new Error("NVIDIA NIM disabled: NVIDIA_NIM_MODEL is not configured");
  }
  const base = new URL(env.NVIDIA_NIM_BASE_URL || "https://integrate.api.nvidia.com");
  if (base.origin !== "https://integrate.api.nvidia.com" || base.pathname !== "/" || base.username || base.password || base.search || base.hash) {
    throw new Error("NVIDIA NIM endpoint is restricted to https://integrate.api.nvidia.com");
  }
  const timeout = Number(env.NVIDIA_NIM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > MAX_TIMEOUT_MS) {
    throw new Error("NVIDIA NIM timeout must be between 1000 and 120000 ms");
  }
  const limits = getNvidiaNimLimits(env);
  return { apiKey: env.NVIDIA_NIM_API_KEY, model: env.NVIDIA_NIM_MODEL.trim(), models: getNvidiaNimModels(env), base, timeout, limits };
}

export function isNvidiaNimConfigured(env, now = Date.now()) {
  try { validateConfig(env, now); return true; }
  catch { return false; }
}

async function readNvidiaNimStream(response, expectedModel) {
  if (!response.body || typeof response.body.getReader !== "function") {
    throw new Error("NVIDIA NIM streaming response body is unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";
  let returnedModel = null;
  let usage = null;
  let done = false;

  const consumeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (data === "[DONE]") { done = true; return; }
    if (!data) return;
    let chunk;
    try { chunk = JSON.parse(data); }
    catch { throw new Error("NVIDIA NIM returned malformed streaming JSON"); }
    if (typeof chunk.model === "string") {
      if (returnedModel && returnedModel !== chunk.model) throw new Error("NVIDIA NIM stream changed model identifiers");
      returnedModel = chunk.model;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === "string") output += delta.content;
    if (chunk.usage && Number.isSafeInteger(chunk.usage.prompt_tokens)
        && Number.isSafeInteger(chunk.usage.completion_tokens)) {
      usage = { promptTokens: chunk.usage.prompt_tokens, completionTokens: chunk.usage.completion_tokens };
    }
  };

  try {
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        consumeLine(line);
        if (done) break;
      }
    }
    buffer += decoder.decode();
    if (!done && buffer.trim()) consumeLine(buffer);
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!done) throw new Error("NVIDIA NIM stream ended before [DONE]");
  if (returnedModel !== expectedModel) throw new Error("NVIDIA NIM returned an unverified model identifier");
  if (!output.trim()) throw new Error("NVIDIA NIM returned no text completion");
  if (!usage || !Number.isSafeInteger(usage.promptTokens) || usage.promptTokens < 0
      || !Number.isSafeInteger(usage.completionTokens) || usage.completionTokens < 0) {
    throw new Error("NVIDIA NIM did not return verifiable streamed token usage");
  }
  return { output, model: returnedModel, usage };
}

/**
 * Cloudflare Workers-native NVIDIA NIM adapter.
 * Always uses the single approved Step 5 Preview model. Retries only an
 * explicit HTTP 429 rejection once; all other failures retain their reservation
 * and are never replayed. No model failover or provider fallback is permitted.
 */
export async function completeNvidiaNim(env, request, options = {}) {
  const now = options.now ?? Date.now();
  const config = validateConfig(env, now);
  const ownerId = String(env.TELEGRAM_OWNER_ID || "");
  if (!ownerId || !env.DB || typeof env.DB.prepare !== "function") throw new Error("NVIDIA NIM service control store unavailable; inference blocked");
  const serviceState = await env.DB.prepare("SELECT enabled FROM nvidia_runtime_control WHERE owner_id=?").bind(ownerId).first();
  if (Number(serviceState?.enabled || 0) !== 1) throw new Error("NVIDIA NIM service is OFF; owner must enable it through Telegram");
  await assertNvidiaProviderRegisteredForDevelopment(env.DB);
  if (!request || typeof request !== "object") throw new Error("NVIDIA NIM request is required");
  if (typeof request.input !== "string" || !request.input.trim()) throw new Error("NVIDIA NIM input must be non-empty");
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  const inputBytes = new TextEncoder().encode(systemPrompt + request.input).byteLength;
  if (inputBytes > MAX_INPUT_BYTES) throw new Error("NVIDIA NIM input exceeds the 8000-byte limit");
  const outputTokens = request.maxOutputTokens;
  const reasoningEffort = request.reasoningEffort ?? "low";
  if (!["low", "medium", "high"].includes(reasoningEffort)) {
    throw new Error("NVIDIA NIM reasoningEffort must be low, medium, or high");
  }
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > MAX_OUTPUT_TOKENS) {
    throw new Error("NVIDIA NIM maxOutputTokens must be between 1 and 4096");
  }

  const failures = [];
  for (const model of config.models) {
    const provider = PROVIDER + ":" + model;
    let retry429 = true;
    while (true) {
      const requestStartedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort("NVIDIA NIM timeout"), config.timeout);
      let response;
      let streamed;
      try {
        response = await fetch(new URL("/v1/chat/completions", config.base), {
          method: "POST",
          headers: {
            authorization: "Bearer " + config.apiKey,
            "content-type": "application/json",
            accept: "text/event-stream"
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
              { role: "user", content: request.input }
            ],
            max_tokens: outputTokens,
            reasoning_effort: reasoningEffort,
            temperature: 0.2,
            stream: true,
            stream_options: { include_usage: true }
          }),
          signal: controller.signal
        });
        if (response.ok) streamed = await readNvidiaNimStream(response, model);
      } catch (error) {
        // A network error/timeout can happen after NVIDIA accepted the request.
        // Retain its reservation and stop: never replay an ambiguous dispatch.
        console.error(JSON.stringify({
          event: "nvidia_nim_transport_failure",
          model,
          endpoint: config.base.origin,
          timeout_ms: config.timeout,
          latency_ms: Date.now() - requestStartedAt,
          error_name: error instanceof Error ? error.name : "unknown",
          error_message: String(error?.message || "unknown").slice(0, 180),
          cause_name: String(error?.cause?.name || "").slice(0, 80),
          cause_code: String(error?.cause?.code || "").slice(0, 80),
          cause_message: String(error?.cause?.message || "").slice(0, 180)
        }));
        throw new Error("NVIDIA NIM request failed or timed out; replay blocked");
      } finally {
        clearTimeout(timer);
      }
      const responseReceivedAt = Date.now();

      if (response.status === 429 && retry429) {
        // HTTP 429 is an explicit provider rejection. Retry this model once after a short delay.
        retry429 = false;
        await new Promise(resolve => setTimeout(resolve, 250));
        continue;
      }
      if (response.status === 404 || response.status === 410 || response.status === 429) {
        // These statuses indicate explicit rejection. There is no alternate model; stop here.
        failures.push(model + ": HTTP " + response.status);
        break;
      }
      if (!response.ok) {
        // Treat all other failures, especially 5xx, as ambiguous and do not fail over.
        throw new Error("NVIDIA NIM inference failed with HTTP " + response.status + "; replay blocked");
      }

      if (!streamed) throw new Error("NVIDIA NIM returned no verified streaming completion; reservation retained");
      const { output, model: returnedModel, usage } = streamed;
      await recordProviderUsage(env.DB, provider, usage.promptTokens, usage.completionTokens, 0, new Date());
      return {
        output,
        provider: PROVIDER,
        model: returnedModel,
        latencyMs: responseReceivedAt - requestStartedAt,
        usage: { inputTokens: usage.promptTokens, outputTokens: usage.completionTokens }
      };
    }
  }
  throw new AggregateError(failures.map(message => new Error(message)),
    "The configured NVIDIA NIM Step 5 Preview endpoint rejected the request; no model or provider fallback was attempted");
}

export const NVIDIA_NIM_LIMITS = Object.freeze(getNvidiaNimLimits());
