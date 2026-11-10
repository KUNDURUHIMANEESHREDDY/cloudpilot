const PROVIDER = "nvidia-nim";
// No CloudPilot-imposed daily request or token ceiling. NVIDIA account limits and billing terms remain authoritative.
const MAX_REQUESTS_PER_DAY = Number.MAX_SAFE_INTEGER;
const MAX_TOKENS_PER_DAY = Number.MAX_SAFE_INTEGER;
const MAX_INPUT_BYTES = 8000;
const MAX_OUTPUT_TOKENS = 1000;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 30000;
const VERIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function isFreshAttestation(raw, now = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const verifiedAt = Date.parse(raw);
  return Number.isFinite(verifiedAt)
    && verifiedAt <= now + 5 * 60 * 1000
    && now - verifiedAt <= VERIFICATION_MAX_AGE_MS;
}

export function isNvidiaNimProductionEntitlementConfirmed(env, now = Date.now()) {
  // Require an operator-verified NVIDIA AI Enterprise entitlement. A free Developer
  // Program/API trial marker is deliberately not accepted for production inference.
  return typeof env.NVIDIA_NIM_AI_ENTERPRISE_LICENSE_ID === "string"
    && Boolean(env.NVIDIA_NIM_AI_ENTERPRISE_LICENSE_ID.trim())
    && isFreshAttestation(env.NVIDIA_NIM_AI_ENTERPRISE_LICENSE_VERIFIED_AT, now);
}

export function isNvidiaNimZeroCostConfirmed(env, now = Date.now()) {
  // Fail closed unless the account's zero-cash-cost terms have been independently checked.
  return env.NVIDIA_NIM_ZERO_COST_LIMIT_INR === "0"
    && isFreshAttestation(env.NVIDIA_NIM_ZERO_COST_VERIFIED_AT, now);
}

export function isNvidiaNimBillingReconciled(env, now = Date.now()) {
  // The inference response exposes token usage, not a billable monetary amount.
  // Require a recent manual reconciliation against NVIDIA's account billing/credit ledger.
  return isFreshAttestation(env.NVIDIA_NIM_BILLING_RECONCILED_AT, now);
}

export function getNvidiaNimReadiness(env, runtimeEnabled = false, now = Date.now()) {
  const entitlement = isNvidiaNimProductionEntitlementConfirmed(env, now);
  const zeroCost = isNvidiaNimZeroCostConfirmed(env, now);
  const billingReconciled = isNvidiaNimBillingReconciled(env, now);
  const configured = isNvidiaNimConfigured(env, now);
  const flagsEnabled = env.NVIDIA_NIM_EXECUTION_ENABLED === "true"
    || env.NVIDIA_NIM_PLANNING_ENABLED === "true";
  let reason = null;
  if (!entitlement) reason = "production_entitlement_unverified";
  else if (!zeroCost) reason = "zero_cost_terms_unverified";
  else if (!billingReconciled) reason = "billing_reconciliation_unverified";
  else if (!configured) reason = "provider_configuration_incomplete";
  else if (!flagsEnabled) reason = "feature_flags_disabled";
  else if (!runtimeEnabled) reason = "runtime_disabled";
  return {
    status: reason ? "disabled" : "ready",
    configured,
    runtime_enabled: Boolean(runtimeEnabled),
    production_entitlement_verified: entitlement,
    zero_cost_verified: zeroCost,
    billing_reconciled: billingReconciled,
    reason
  };
}

function validateConfig(env, now = Date.now()) {
  if (!isNvidiaNimProductionEntitlementConfirmed(env, now)) {
    throw new Error("NVIDIA NIM disabled: NVIDIA AI Enterprise production entitlement is missing or unverified");
  }
  if (!isNvidiaNimZeroCostConfirmed(env, now)) {
    throw new Error("NVIDIA NIM disabled: zero-cost account terms are missing or unverified");
  }
  if (!isNvidiaNimBillingReconciled(env, now)) {
    throw new Error("NVIDIA NIM disabled: latest NVIDIA billing/credit reconciliation is missing or stale");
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
    throw new Error("NVIDIA NIM timeout must be between 1000 and 30000 ms");
  }
  return { apiKey: env.NVIDIA_NIM_API_KEY, model: env.NVIDIA_NIM_MODEL.trim(), base, timeout };
}

export function isNvidiaNimConfigured(env, now = Date.now()) {
  try { validateConfig(env, now); return true; }
  catch { return false; }
}

async function reserveDailyQuota(db, tokens, now = new Date()) {
  if (!db || typeof db.prepare !== "function") throw new Error("D1 quota store unavailable; inference blocked");
  if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > MAX_TOKENS_PER_DAY) {
    throw new Error("NVIDIA NIM token reservation exceeds the safe accounting range");
  }
  const day = now.toISOString().slice(0, 10);
  const updatedAt = now.toISOString();
  // Single conditional UPSERT is atomic; daily counters remain observable without imposing a practical CloudPilot ceiling.
  const result = await db.prepare(`
    INSERT INTO inference_quota_daily
      (quota_date, provider, requests_reserved, requests_used, tokens_reserved, tokens_used,
       max_requests, max_tokens, cost_microunits, max_cost_microunits, status, updated_at)
    VALUES (?, ?, 1, 0, ?, 0, ?, ?, 0, 0, 'active', ?)
    ON CONFLICT(quota_date, provider) DO UPDATE SET
      requests_reserved = inference_quota_daily.requests_reserved + 1,
      tokens_reserved = inference_quota_daily.tokens_reserved + excluded.tokens_reserved,
      updated_at = excluded.updated_at
    WHERE inference_quota_daily.status = 'active'
      AND inference_quota_daily.cost_microunits = 0
      AND inference_quota_daily.max_cost_microunits = 0
      AND inference_quota_daily.requests_reserved + inference_quota_daily.requests_used < inference_quota_daily.max_requests
      AND inference_quota_daily.tokens_reserved + inference_quota_daily.tokens_used + excluded.tokens_reserved <= inference_quota_daily.max_tokens
    RETURNING quota_date, provider, requests_reserved, tokens_reserved
  `).bind(day, PROVIDER, tokens, MAX_REQUESTS_PER_DAY, MAX_TOKENS_PER_DAY, updatedAt).first();
  if (!result) throw new Error("NVIDIA NIM zero-cost quota is paused or unavailable; inference blocked");
  return { day, tokens };
}

async function settleReservation(db, reservation, actualTokens, now = new Date()) {
  if (!Number.isSafeInteger(actualTokens) || actualTokens < 0 || actualTokens > reservation.tokens) {
    // Keep the reservation consumed if provider usage is missing or exceeds the reservation.
    throw new Error("NVIDIA NIM usage exceeded its reservation; quota remains conservatively reserved");
  }
  const result = await db.prepare(`
    UPDATE inference_quota_daily
    SET requests_reserved = requests_reserved - 1,
        requests_used = requests_used + 1,
        tokens_reserved = tokens_reserved - ?,
        tokens_used = tokens_used + ?,
        updated_at = ?
    WHERE quota_date = ? AND provider = ?
      AND requests_reserved >= 1 AND tokens_reserved >= ?
      AND cost_microunits = 0 AND max_cost_microunits = 0
    RETURNING requests_used, tokens_used
  `).bind(reservation.tokens, actualTokens, now.toISOString(), reservation.day, PROVIDER, reservation.tokens).first();
  if (!result) throw new Error("NVIDIA NIM quota settlement failed; reservation remains conservative");
}

/**
 * Cloudflare Workers-native NVIDIA NIM adapter.
 * No automatic retry and no provider fallback: a failed/ambiguous request
 * remains charged against the reservation to prevent duplicate paid dispatch.
 */
export async function completeNvidiaNim(env, request, options = {}) {
  const now = options.now ?? Date.now();
  const config = validateConfig(env, now);
  const ownerId = String(env.TELEGRAM_OWNER_ID || "");
  if (!ownerId || !env.DB || typeof env.DB.prepare !== "function") throw new Error("NVIDIA NIM service control store unavailable; inference blocked");
  const serviceState = await env.DB.prepare("SELECT enabled FROM nvidia_runtime_control WHERE owner_id=?").bind(ownerId).first();
  if (Number(serviceState?.enabled || 0) !== 1) throw new Error("NVIDIA NIM service is OFF; owner must enable it through Telegram");
  if (!request || request.estimatedCostInr !== 0) throw new Error("NVIDIA NIM dispatch blocked: estimated cost must be exactly INR 0");
  if (typeof request.input !== "string" || !request.input.trim()) throw new Error("NVIDIA NIM input must be non-empty");
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  const inputBytes = new TextEncoder().encode(systemPrompt + request.input).byteLength;
  if (inputBytes > MAX_INPUT_BYTES) throw new Error("NVIDIA NIM input exceeds the 8000-byte limit");
  const outputTokens = request.maxOutputTokens;
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > MAX_OUTPUT_TOKENS) {
    throw new Error("NVIDIA NIM maxOutputTokens must be between 1 and 1000");
  }
  const reservation = await reserveDailyQuota(env.DB, inputBytes + outputTokens, new Date(now));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("NVIDIA NIM timeout"), config.timeout);
  let response;
  try {
    response = await fetch(new URL("/v1/chat/completions", config.base), {
      method: "POST",
      headers: {
        authorization: "Bearer " + config.apiKey,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
          { role: "user", content: request.input }
        ],
        max_tokens: outputTokens,
        temperature: 0.2,
        stream: false
      }),
      signal: controller.signal
    });
  } catch {
    // Reservation deliberately remains consumed: timeout/network failure may
    // occur after the provider accepted the request.
    throw new Error("NVIDIA NIM request failed or timed out; reservation retained and automatic retry disabled");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    // Retain reservation on every non-2xx response; no fallback is attempted.
    throw new Error("NVIDIA NIM inference failed with HTTP " + response.status + "; reservation retained");
  }
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error("NVIDIA NIM returned invalid JSON; reservation retained"); }
  const output = payload?.choices?.[0]?.message?.content;
  if (typeof output !== "string") throw new Error("NVIDIA NIM returned no text completion; reservation retained");
  const promptTokens = payload?.usage?.prompt_tokens;
  const completionTokens = payload?.usage?.completion_tokens;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0
      || !Number.isSafeInteger(completionTokens) || completionTokens < 0) {
    throw new Error("NVIDIA NIM did not return verifiable token usage; reservation retained");
  }
  await settleReservation(env.DB, reservation, promptTokens + completionTokens, new Date());
  return {
    output,
    provider: PROVIDER,
    model: config.model,
    usage: { inputTokens: promptTokens, outputTokens: completionTokens }
  };
}

export const NVIDIA_NIM_LIMITS = Object.freeze({
  maxRequestsPerDay: MAX_REQUESTS_PER_DAY,
  maxTokensPerDay: MAX_TOKENS_PER_DAY,
  maxInputBytes: MAX_INPUT_BYTES,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  maxTimeoutMs: MAX_TIMEOUT_MS
});
