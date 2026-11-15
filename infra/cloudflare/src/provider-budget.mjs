const dayKey = (date) => date.toISOString().slice(0, 10);
const monthKey = (date) => date.toISOString().slice(0, 7);

function readPositiveLimit(env, name, fallback, maximum) {
  const raw = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > maximum) {
    throw new Error(name + " must be between 1 and " + maximum);
  }
  return raw;
}

export function readProviderLimits(env, prefix) {
  const inputRate = Number(env[prefix + "_INPUT_MICRO_USD_PER_TOKEN"]);
  const outputRate = Number(env[prefix + "_OUTPUT_MICRO_USD_PER_TOKEN"]);
  if (!Number.isSafeInteger(inputRate) || inputRate < 1 || inputRate > 1000000
      || !Number.isSafeInteger(outputRate) || outputRate < 1 || outputRate > 1000000) {
    throw new Error(prefix + " input/output per-token pricing must be explicitly configured in micro-USD");
  }
  return {
    inputBytes: readPositiveLimit(env, prefix + "_MAX_INPUT_BYTES", 16000, 32000),
    outputTokens: readPositiveLimit(env, prefix + "_MAX_OUTPUT_TOKENS", 2048, 8192),
    timeoutMs: readPositiveLimit(env, prefix + "_TIMEOUT_MS", 30000, 60000),
    inputRate,
    outputRate,
  };
}

export function providerAttestationName(provider) {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_BILLING_AND_TERMS_ATTESTED";
}
export function providerAttestationValue(provider) {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_COMMERCIAL_PRODUCTION_CONFIRMED_V1";
}
export function isProviderBillingAttested(env, provider) {
  return env[providerAttestationName(provider)] === providerAttestationValue(provider);
}
export function providerEstimateCostMicros(inputTokens, outputTokens, limits) {
  return inputTokens * limits.inputRate + outputTokens * limits.outputRate;
}

// Compatibility metadata only. This does not reserve against internal CloudPilot quotas.
export async function reserveProviderUsage(db, provider, inputBytes, maxOutputTokens, limits, now) {
  if (!db || typeof db.prepare !== "function") throw new Error("Provider usage ledger is unavailable");
  const date = now instanceof Date ? now : new Date(now);
  return { provider, day: dayKey(date), month: monthKey(date), reservedTokens: inputBytes + maxOutputTokens };
}

export async function recordProviderUsage(db, provider, inputTokens, outputTokens, costMicros, now = new Date()) {
  if (!db || typeof db.prepare !== "function") throw new Error("Provider usage ledger is unavailable");
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0
      || !Number.isSafeInteger(outputTokens) || outputTokens < 0
      || !Number.isSafeInteger(costMicros) || costMicros < 0) {
    throw new Error("Provider usage values must be non-negative safe integers");
  }
  const date = now instanceof Date ? now : new Date(now);
  await db.prepare(
    "INSERT INTO inference_usage_events (event_id,usage_date,usage_month,provider,request_count,token_count,cost_micros,recorded_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?) RETURNING event_id"
  ).bind(crypto.randomUUID(), dayKey(date), monthKey(date), provider, inputTokens + outputTokens, costMicros, date.toISOString()).first();
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, costMicros };
}

export async function settleProviderUsage(db, reservation, inputTokens, outputTokens, limits, now) {
  const cost = providerEstimateCostMicros(inputTokens, outputTokens, limits);
  return recordProviderUsage(db, reservation.provider, inputTokens, outputTokens, cost, now);
}
