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
    requestsPerDay: limit(env, "ANTHROPIC_MAX_REQUESTS_PER_DAY", 25, 1000),
    tokensPerDay: limit(env, "ANTHROPIC_MAX_TOKENS_PER_DAY", 40000, 1000000),
    inputBytes: limit(env, "ANTHROPIC_MAX_INPUT_BYTES", 16000, 32000),
    outputTokens: limit(env, "ANTHROPIC_MAX_OUTPUT_TOKENS", 4096, 4096),
    monthlyCents: limit(env, "ANTHROPIC_MAX_MONTHLY_COST_CENTS", 500, 2500),
    requestsPerMonth: limit(env, "ANTHROPIC_MAX_REQUESTS_PER_MONTH", 100, 1000),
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
const monthlyBudgetMicros = (limits) => limits.monthlyCents * 10000;

function estimateCostMicros(inputBytes, outputTokens) {
  // UTF-8 bytes conservatively reserve input cost; actual provider usage settles the reservation.
  return inputBytes * INPUT_MICRO_USD_PER_TOKEN + outputTokens * OUTPUT_MICRO_USD_PER_TOKEN;
}
function billedCostMicros(inputTokens, outputTokens) {
  return inputTokens * INPUT_MICRO_USD_PER_TOKEN + outputTokens * OUTPUT_MICRO_USD_PER_TOKEN;
}

async function reserveDaily(db, tokens, limits, now) {
  const result = await db.prepare(`
    INSERT INTO inference_quota_daily
      (quota_date,provider,requests_reserved,requests_used,tokens_reserved,tokens_used,max_requests,max_tokens,status,updated_at)
    VALUES (?, ?, 1, 0, ?, 0, ?, ?, 'active', ?)
    ON CONFLICT(quota_date,provider) DO UPDATE SET
      requests_reserved=inference_quota_daily.requests_reserved+1,
      tokens_reserved=inference_quota_daily.tokens_reserved+excluded.tokens_reserved,
      max_requests=MIN(inference_quota_daily.max_requests,excluded.max_requests),
      max_tokens=MIN(inference_quota_daily.max_tokens,excluded.max_tokens),
      updated_at=excluded.updated_at
    WHERE inference_quota_daily.status='active'
      AND inference_quota_daily.requests_reserved+inference_quota_daily.requests_used
        < MIN(inference_quota_daily.max_requests,excluded.max_requests)
      AND inference_quota_daily.tokens_reserved+inference_quota_daily.tokens_used+excluded.tokens_reserved
        <= MIN(inference_quota_daily.max_tokens,excluded.max_tokens)
    RETURNING quota_date,provider
  `).bind(dayKey(now),providerKey,tokens,limits.requestsPerDay,limits.tokensPerDay,now.toISOString()).first();
  if (!result) throw new Error("Anthropic daily request/token quota exhausted; inference blocked");
  return { day: dayKey(now), provider: providerKey, tokens };
}

async function releaseDaily(db, reservation, now) {
  const result = await db.prepare(`
    UPDATE inference_quota_daily SET requests_reserved=requests_reserved-1,
      tokens_reserved=tokens_reserved-?,updated_at=?
    WHERE quota_date=? AND provider=? AND requests_reserved>=1 AND tokens_reserved>=?
    RETURNING requests_reserved
  `).bind(reservation.tokens,now.toISOString(),reservation.day,reservation.provider,reservation.tokens).first();
  if (!result) throw new Error("Anthropic daily reservation release failed; quota remains conservative");
}

async function settleDaily(db, reservation, actualTokens, now) {
  if (!Number.isSafeInteger(actualTokens) || actualTokens < 0 || actualTokens > reservation.tokens) {
    throw new Error("Anthropic token usage exceeded its reservation; daily quota remains reserved");
  }
  const result = await db.prepare(`
    UPDATE inference_quota_daily SET requests_reserved=requests_reserved-1,
      requests_used=requests_used+1,tokens_reserved=tokens_reserved-?,
      tokens_used=tokens_used+?,updated_at=?
    WHERE quota_date=? AND provider=? AND requests_reserved>=1 AND tokens_reserved>=?
    RETURNING requests_used,tokens_used
  `).bind(reservation.tokens,actualTokens,now.toISOString(),reservation.day,reservation.provider,reservation.tokens).first();
  if (!result) throw new Error("Anthropic daily quota settlement failed; reservation remains conservative");
}

async function reserveMonthly(db, costMicros, limits, now) {
  const result = await db.prepare(`
    INSERT INTO inference_spend_monthly
      (usage_month,provider,requests_reserved,requests_used,cost_reserved_micros,cost_used_micros,
       max_requests,max_cost_micros,status,updated_at)
    VALUES (?, ?, 1, 0, ?, 0, ?, ?, 'active', ?)
    ON CONFLICT(usage_month,provider) DO UPDATE SET
      requests_reserved=inference_spend_monthly.requests_reserved+1,
      cost_reserved_micros=inference_spend_monthly.cost_reserved_micros+excluded.cost_reserved_micros,
      max_requests=MIN(inference_spend_monthly.max_requests,excluded.max_requests),
      max_cost_micros=MIN(inference_spend_monthly.max_cost_micros,excluded.max_cost_micros),
      updated_at=excluded.updated_at
    WHERE inference_spend_monthly.status='active'
      AND inference_spend_monthly.requests_reserved+inference_spend_monthly.requests_used
        < MIN(inference_spend_monthly.max_requests,excluded.max_requests)
      AND inference_spend_monthly.cost_reserved_micros+inference_spend_monthly.cost_used_micros
        +excluded.cost_reserved_micros <= MIN(inference_spend_monthly.max_cost_micros,excluded.max_cost_micros)
    RETURNING usage_month,provider
  `).bind(monthKey(now),PROVIDER,costMicros,limits.requestsPerMonth,monthlyBudgetMicros(limits),now.toISOString()).first();
  if (!result) throw new Error("Anthropic monthly spend/request budget exhausted; inference blocked");
  return { month: monthKey(now), provider: PROVIDER, costMicros };
}

async function settleMonthly(db, reservation, actualCost, now) {
  if (!Number.isSafeInteger(actualCost) || actualCost < 0 || actualCost > reservation.costMicros) {
    throw new Error("Anthropic billed usage exceeded its reservation; monthly budget remains reserved");
  }
  const result = await db.prepare(`
    UPDATE inference_spend_monthly SET requests_reserved=requests_reserved-1,
      requests_used=requests_used+1,cost_reserved_micros=cost_reserved_micros-?,
      cost_used_micros=cost_used_micros+?,updated_at=?
    WHERE usage_month=? AND provider=? AND requests_reserved>=1 AND cost_reserved_micros>=?
    RETURNING requests_used,cost_used_micros
  `).bind(reservation.costMicros,actualCost,now.toISOString(),reservation.month,
    reservation.provider,reservation.costMicros).first();
  if (!result) throw new Error("Anthropic monthly spend settlement failed; reservation remains conservative");
}

export async function getAnthropicStatus(env = {}) {
  const configured = isAnthropicConfigured(env);
  const attested = env.ANTHROPIC_BILLING_AND_TERMS_ATTESTED === TERMS_ATTESTATION;
  const limits = getAnthropicLimits(env);
  const now = new Date();
  let monthRow = null;
  let dayRow = null;
  let ledgerAvailable = false;
  try {
    monthRow = await env.DB.prepare(`
      SELECT requests_reserved,requests_used,cost_reserved_micros,cost_used_micros,status
      FROM inference_spend_monthly WHERE usage_month=? AND provider=? LIMIT 1
    `).bind(monthKey(now),PROVIDER).first();
    dayRow = await env.DB.prepare(`
      SELECT requests_reserved,requests_used,tokens_reserved,tokens_used
      FROM inference_quota_daily WHERE quota_date=? AND provider=? LIMIT 1
    `).bind(dayKey(now),providerKey).first();
    ledgerAvailable = true;
  } catch {
    ledgerAvailable = false;
  }
  const monthlyRequests = Number(monthRow?.requests_reserved || 0) + Number(monthRow?.requests_used || 0);
  const monthlyMicros = Number(monthRow?.cost_reserved_micros || 0) + Number(monthRow?.cost_used_micros || 0);
  let reason = null;
  if (!configured) reason = !env.ANTHROPIC_API_KEY ? "anthropic_api_key_missing"
    : modelFrom(env) !== MODEL ? "anthropic_model_not_allowed" : "anthropic_provider_configuration_incomplete";
  else if (!attested) reason = "anthropic_terms_and_billing_attestation_missing";
  else if (!ledgerAvailable) reason = "anthropic_budget_ledger_unavailable";
  else if (monthlyBudgetMicros(limits) < estimateCostMicros(limits.inputBytes, limits.outputTokens)) {
    reason = "anthropic_budget_below_worst_case_request";
  } else if (monthRow?.status === "paused" || monthlyRequests >= limits.requestsPerMonth
      || monthlyMicros >= monthlyBudgetMicros(limits)) reason = "anthropic_monthly_budget_exhausted";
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
    budget_ledger_available: ledgerAvailable,
    monthly_budget_usd: limits.monthlyCents / 100,
    monthly_reserved_and_used_usd: Number((monthlyMicros / 1000000).toFixed(6)),
    monthly_requests_reserved_and_used: monthlyRequests,
    monthly_request_limit: limits.requestsPerMonth,
    daily_requests_reserved_and_used: Number(dayRow?.requests_reserved || 0) + Number(dayRow?.requests_used || 0),
    daily_request_limit: limits.requestsPerDay,
    daily_token_limit: limits.tokensPerDay,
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
  const reservation = {
    tokens: inputBytes + maxOutputTokens,
    costMicros: estimateCostMicros(inputBytes,maxOutputTokens),
  };
  if (reservation.tokens > limits.tokensPerDay) {
    throw new Error("Anthropic request reservation exceeds the configured daily token budget");
  }
  if (reservation.costMicros > monthlyBudgetMicros(limits)) {
    throw new Error("Anthropic single-request reservation exceeds the configured monthly spend budget");
  }
  const daily = await reserveDaily(env.DB,reservation.tokens,limits,now);
  let monthly;
  try {
    monthly = await reserveMonthly(env.DB,reservation.costMicros,limits,now);
  } catch (error) {
    await releaseDaily(env.DB,daily,now);
    throw error;
  }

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
  } catch {
    throw new Error("Anthropic request outcome is ambiguous; quota/spend reservation retained and no retry attempted");
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("Anthropic rejected API authentication or account access (HTTP " + response.status + "); no retry attempted");
    }
    if (response.status === 429) {
      throw new Error("Anthropic rate or provider spend limit reached (HTTP 429); no retry attempted");
    }
    throw new Error("Anthropic Messages API failed (HTTP " + response.status + "); quota/spend reservation retained and no retry attempted");
  }
  let body;
  try { body = await response.json(); }
  catch { throw new Error("Anthropic returned a non-JSON response; reservation retained and no retry attempted"); }
  if (body?.type !== "message" || body.model !== model || !Array.isArray(body.content)) {
    throw new Error("Anthropic response failed message/model validation; reservation retained");
  }
  const output = body.content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("");
  const inputTokens = Number(body.usage?.input_tokens);
  const outputTokens = Number(body.usage?.output_tokens);
  if (!output.trim() || !Number.isSafeInteger(inputTokens) || inputTokens < 0
      || !Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > maxOutputTokens) {
    throw new Error("Anthropic response omitted valid text or verifiable token usage; reservation retained");
  }
  const actualCost = billedCostMicros(inputTokens,outputTokens);
  await settleMonthly(env.DB,monthly,actualCost,now);
  await settleDaily(env.DB,daily,inputTokens+outputTokens,now);
  return {
    output, provider: PROVIDER, model,
    latencyMs: Date.now()-startedAt,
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
