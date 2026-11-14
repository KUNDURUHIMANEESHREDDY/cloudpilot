const dayKey = (date) => date.toISOString().slice(0, 10);
const monthKey = (date) => date.toISOString().slice(0, 7);

export function readProviderLimits(env, prefix) {
  const read = (suffix, fallback, maximum) => {
    const name = prefix + "_" + suffix;
    const raw = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > maximum) throw new Error(name + " must be between 1 and " + maximum);
    return raw;
  };
  const inputRate = Number(env[prefix + "_INPUT_MICRO_USD_PER_TOKEN"]);
  const outputRate = Number(env[prefix + "_OUTPUT_MICRO_USD_PER_TOKEN"]);
  if (!Number.isSafeInteger(inputRate) || inputRate < 1 || inputRate > 1000000
      || !Number.isSafeInteger(outputRate) || outputRate < 1 || outputRate > 1000000) {
    throw new Error(prefix + " input/output per-token pricing must be explicitly configured in micro-USD");
  }
  return {
    requestsPerDay: read("MAX_REQUESTS_PER_DAY", 25, 1000),
    tokensPerDay: read("MAX_TOKENS_PER_DAY", 40000, 1000000),
    inputBytes: read("MAX_INPUT_BYTES", 16000, 32000),
    outputTokens: read("MAX_OUTPUT_TOKENS", 2048, 8192),
    monthlyCents: read("MAX_MONTHLY_COST_CENTS", 500, 2500),
    requestsPerMonth: read("MAX_REQUESTS_PER_MONTH", 100, 1000),
    timeoutMs: read("TIMEOUT_MS", 30000, 60000),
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

export async function reserveProviderUsage(db, provider, inputBytes, maxOutputTokens, limits, now) {
  if (!db || typeof db.prepare !== "function") throw new Error("Provider budget ledger is unavailable");
  const reservedTokens = inputBytes + maxOutputTokens;
  const reservedCost = providerEstimateCostMicros(inputBytes, maxOutputTokens, limits);
  const day = dayKey(now);
  const month = monthKey(now);
  const daily = await db.prepare(`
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
    RETURNING quota_date
  `).bind(day,provider,reservedTokens,limits.requestsPerDay,limits.tokensPerDay,now.toISOString()).first();
  if (!daily) throw new Error(provider + " daily request/token quota exhausted; inference blocked");
  try {
    const monthly = await db.prepare(`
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
      RETURNING usage_month
    `).bind(month,provider,reservedCost,limits.requestsPerMonth,limits.monthlyCents*10000,now.toISOString()).first();
    if (!monthly) throw new Error(provider + " monthly spend/request budget exhausted; inference blocked");
  } catch (error) {
    await db.prepare(`
      UPDATE inference_quota_daily SET requests_reserved=requests_reserved-1,
        tokens_reserved=tokens_reserved-?,updated_at=?
      WHERE quota_date=? AND provider=? AND requests_reserved>=1 AND tokens_reserved>=?
    `).bind(reservedTokens,now.toISOString(),day,provider,reservedTokens).run();
    throw error;
  }
  return { provider, day, month, reservedTokens, reservedCost };
}

export async function settleProviderUsage(db, reservation, inputTokens, outputTokens, limits, now) {
  const actualTokens = inputTokens + outputTokens;
  const actualCost = providerEstimateCostMicros(inputTokens, outputTokens, limits);
  if (!Number.isSafeInteger(actualTokens) || actualTokens < 0 || actualTokens > reservation.reservedTokens
      || !Number.isSafeInteger(actualCost) || actualCost < 0 || actualCost > reservation.reservedCost) {
    throw new Error("Provider usage exceeded its conservative reservation; budget reservation retained");
  }
  const monthly = await db.prepare(`
    UPDATE inference_spend_monthly SET requests_reserved=requests_reserved-1,
      requests_used=requests_used+1,cost_reserved_micros=cost_reserved_micros-?,
      cost_used_micros=cost_used_micros+?,updated_at=?
    WHERE usage_month=? AND provider=? AND requests_reserved>=1 AND cost_reserved_micros>=?
    RETURNING requests_used
  `).bind(reservation.reservedCost,actualCost,now.toISOString(),reservation.month,
    reservation.provider,reservation.reservedCost).first();
  if (!monthly) throw new Error("Provider monthly budget settlement failed; reservation retained");
  const daily = await db.prepare(`
    UPDATE inference_quota_daily SET requests_reserved=requests_reserved-1,
      requests_used=requests_used+1,tokens_reserved=tokens_reserved-?,
      tokens_used=tokens_used+?,updated_at=?
    WHERE quota_date=? AND provider=? AND requests_reserved>=1 AND tokens_reserved>=?
    RETURNING requests_used
  `).bind(reservation.reservedTokens,actualTokens,now.toISOString(),reservation.day,
    reservation.provider,reservation.reservedTokens).first();
  if (!daily) throw new Error("Provider daily quota settlement failed; reservation retained");
  return { inputTokens, outputTokens, totalTokens: actualTokens, costMicros: actualCost };
}
