export const CLOUDFLARE_WORKERS_AI_PROVIDER = "cloudflare-workers-ai";
export const CLOUDFLARE_WORKERS_AI_MODEL = "@cf/zai-org/glm-4.7-flash";
export const CLOUDFLARE_WORKERS_AI_FREE_DAILY_NEURONS = 10000;
const DEFAULT_DAILY_NEURON_CEILING = 8000;
const DEFAULT_DAILY_REQUEST_CEILING = 100;
const VERIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_INPUT_BYTES = 8000;
const MAX_OUTPUT_TOKENS = 4096;

// GLM-4.7-Flash: $0.0605/M input tokens and $0.40/M output tokens.
// Workers AI bills $0.011/1,000 neurons. A 25% reserve margin is applied.
function estimateNeurons(inputTokens, outputTokens) {
  const neurons = inputTokens * 0.0055 + outputTokens * 0.036364;
  return Math.max(1, Math.ceil(neurons * 1.25));
}

function freshFreePlanVerification(env, now = Date.now()) {
  if (env.CLOUDPILOT_WORKERS_AI_BILLING_PLAN !== "workers_free") return false;
  const verifiedAt = Date.parse(String(env.CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT || ""));
  return Number.isFinite(verifiedAt) && verifiedAt > 0
    && verifiedAt <= now
    && now - verifiedAt <= VERIFICATION_MAX_AGE_MS;
}

export function isCloudflareWorkersAIConfigured(env = {}, now = Date.now()) {
  return String(env.CLOUDPILOT_ENV || "").trim().toLowerCase() === "production"
    && env.CLOUDPILOT_WORKERS_AI_ENABLED === "true"
    && env.CLOUDPILOT_WORKERS_AI_MODEL === CLOUDFLARE_WORKERS_AI_MODEL
    && freshFreePlanVerification(env, now)
    && typeof env.AI?.run === "function"
    && typeof env.TELEGRAM_OWNER_ID === "string"
    && env.TELEGRAM_OWNER_ID.length > 0
    && typeof env.DB?.prepare === "function";
}

/**
 * Owner-invoked after checking Cloudflare Dashboard > Workers & Pages > Plan.
 * This never upgrades an account or changes billing; it records only a fresh
 * Workers Free verification supplied as deployment configuration.
 */
export async function verifyCloudflareWorkersAIFreePlan(env, now = new Date()) {
  if (!isCloudflareWorkersAIConfigured(env, now.getTime())) {
    return {
      ok: false,
      reason: "Set CLOUDPILOT_WORKERS_AI_ENABLED=true, model binding, CLOUDPILOT_WORKERS_AI_BILLING_PLAN=workers_free, and a recent CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT only after confirming Workers Free in the Cloudflare dashboard.",
    };
  }
  const at = now.toISOString();
  const verifiedAt = String(env.CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT);
  await env.DB.prepare(`
    INSERT INTO cloudflare_workers_ai_provider_registry (
      provider,model_id,allowed_environment,enabled,billing_plan,
      entitlement_status,max_daily_neurons,max_requests_per_day,
      max_cost_microunits,verified_at,created_at,updated_at
    ) VALUES (?,?, 'production',1,'workers_free','workers_free_verified',8000,100,0,?,?,?)
    ON CONFLICT(provider) DO UPDATE SET
      model_id=excluded.model_id,
      allowed_environment='production',
      enabled=1,
      billing_plan='workers_free',
      entitlement_status='workers_free_verified',
      max_daily_neurons=MIN(cloudflare_workers_ai_provider_registry.max_daily_neurons,8000),
      max_requests_per_day=MIN(cloudflare_workers_ai_provider_registry.max_requests_per_day,100),
      max_cost_microunits=0,
      verified_at=excluded.verified_at,
      updated_at=excluded.updated_at
  `).bind(
    CLOUDFLARE_WORKERS_AI_PROVIDER,
    CLOUDFLARE_WORKERS_AI_MODEL,
    verifiedAt, at, at
  ).run();
  return { ok: true, provider: CLOUDFLARE_WORKERS_AI_PROVIDER, model: CLOUDFLARE_WORKERS_AI_MODEL, verified_at: at };
}

export async function getCloudflareWorkersAIProviderStatus(env = {}, runtimeEnabled = false, now = Date.now()) {
  const base = {
    status: "disabled",
    provider: CLOUDFLARE_WORKERS_AI_PROVIDER,
    model_id: CLOUDFLARE_WORKERS_AI_MODEL,
    enabled: false,
    production_eligible: false,
    zero_cost_verified: false,
    runtime_enabled: Boolean(runtimeEnabled),
    daily_neuron_ceiling: 0,
    daily_request_ceiling: 0,
    reason: "provider_registry_unavailable",
  };
  if (!env.DB || typeof env.DB.prepare !== "function") return base;
  let row;
  try {
    row = await env.DB.prepare(
      "SELECT provider,model_id,allowed_environment,enabled,billing_plan,entitlement_status,max_daily_neurons,max_requests_per_day,max_cost_microunits,verified_at FROM cloudflare_workers_ai_provider_registry WHERE provider=? LIMIT 1"
    ).bind(CLOUDFLARE_WORKERS_AI_PROVIDER).first();
  } catch {
    return base;
  }
  if (!row) return { ...base, reason: "provider_registry_entry_missing" };
  const verificationFresh = freshFreePlanVerification(env, now)
    && Number.isFinite(Date.parse(String(row.verified_at || "")))
    && Math.abs(Date.parse(String(row.verified_at)) - Date.parse(String(env.CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT))) < 1000;
  const checks = [
    [row.model_id === CLOUDFLARE_WORKERS_AI_MODEL, "model_mismatch"],
    [row.allowed_environment === "production", "environment_scope_invalid"],
    [Number(row.enabled) === 1, "provider_disabled"],
    [row.billing_plan === "workers_free" && row.entitlement_status === "workers_free_verified" && verificationFresh, "production_zero_cost_entitlement_unverified"],
    [Number(row.max_cost_microunits) === 0, "nonzero_cost_ceiling"],
    [Number.isSafeInteger(Number(row.max_daily_neurons)) && Number(row.max_daily_neurons) > 0 && Number(row.max_daily_neurons) <= 8000, "daily_neuron_ceiling_invalid"],
    [Number.isSafeInteger(Number(row.max_requests_per_day)) && Number(row.max_requests_per_day) > 0 && Number(row.max_requests_per_day) <= 100, "daily_request_ceiling_invalid"],
    [isCloudflareWorkersAIConfigured(env, now), "worker_binding_or_free_plan_verification_missing"],
  ];
  const failed = checks.find(([ok]) => !ok);
  const eligible = !failed;
  return {
    status: eligible ? "ready" : "disabled",
    provider: CLOUDFLARE_WORKERS_AI_PROVIDER,
    model_id: CLOUDFLARE_WORKERS_AI_MODEL,
    enabled: Number(row.enabled) === 1,
    production_eligible: eligible,
    zero_cost_verified: eligible && Number(row.max_cost_microunits) === 0,
    runtime_enabled: Boolean(runtimeEnabled),
    billing_plan: row.billing_plan,
    entitlement_status: row.entitlement_status,
    daily_neuron_ceiling: Number(row.max_daily_neurons),
    daily_request_ceiling: Number(row.max_requests_per_day),
    max_cost_microunits: Number(row.max_cost_microunits),
    verified_at: row.verified_at,
    reason: failed?.[1] || null,
  };
}

async function reserveDailyNeurons(db, ownerId, reservation, limits, now) {
  const row = await db.prepare(`
    INSERT INTO cloudflare_workers_ai_quota_daily
      (quota_date,owner_id,requests_reserved,requests_used,neurons_reserved,neurons_used,max_requests,max_neurons,status,updated_at)
    VALUES (?,?,1,0,?,0,?,?,'active',?)
    ON CONFLICT(quota_date,owner_id) DO UPDATE SET
      requests_reserved=cloudflare_workers_ai_quota_daily.requests_reserved+1,
      neurons_reserved=cloudflare_workers_ai_quota_daily.neurons_reserved+excluded.neurons_reserved,
      max_requests=MIN(cloudflare_workers_ai_quota_daily.max_requests,excluded.max_requests),
      max_neurons=MIN(cloudflare_workers_ai_quota_daily.max_neurons,excluded.max_neurons),
      status='active',
      updated_at=excluded.updated_at
    WHERE cloudflare_workers_ai_quota_daily.requests_reserved
            + cloudflare_workers_ai_quota_daily.requests_used + 1
          <= MIN(cloudflare_workers_ai_quota_daily.max_requests,excluded.max_requests)
      AND cloudflare_workers_ai_quota_daily.neurons_reserved
            + cloudflare_workers_ai_quota_daily.neurons_used + excluded.neurons_reserved
          <= MIN(cloudflare_workers_ai_quota_daily.max_neurons,excluded.max_neurons)
    RETURNING requests_reserved,requests_used,neurons_reserved,neurons_used
  `).bind(
    reservation.day, ownerId, reservation.neurons,
    limits.maxRequestsPerDay, limits.maxNeuronsPerDay, now
  ).first();
  if (!row) throw new Error("Cloudflare Workers AI daily zero-cost quota is exhausted; no model request was sent");
}

async function settleDailyNeurons(db, ownerId, reservation, actualNeurons, now) {
  const row = await db.prepare(`
    UPDATE cloudflare_workers_ai_quota_daily
    SET requests_reserved=requests_reserved-1,
        requests_used=requests_used+1,
        neurons_reserved=neurons_reserved-?,
        neurons_used=neurons_used+?,
        updated_at=?
    WHERE quota_date=? AND owner_id=?
      AND requests_reserved>=1 AND neurons_reserved>=?
      AND ?<=?
    RETURNING requests_used,neurons_used
  `).bind(
    reservation.neurons, actualNeurons, now,
    reservation.day, ownerId, reservation.neurons,
    actualNeurons, reservation.neurons
  ).first();
  if (!row) throw new Error("Cloudflare Workers AI quota settlement failed; reservation remains conservative");
  return row;
}

/**
 * Production adapter only. Workers Free receives 10,000 neurons/day at no
 * charge; this Worker reserves at most 8,000/day for its own owner. A Workers
 * Paid plan is deliberately rejected because usage above 10,000 can be billed.
 */
export async function completeCloudflareWorkersAI(env, request, options = {}) {
  const now = options.now ?? Date.now();
  if (!isCloudflareWorkersAIConfigured(env, now)) {
    throw new Error("Cloudflare Workers AI production configuration or fresh Workers Free verification is missing");
  }
  const ownerId = String(env.TELEGRAM_OWNER_ID);
  const control = await env.DB.prepare(
    "SELECT enabled FROM nvidia_runtime_control WHERE owner_id=?"
  ).bind(ownerId).first();
  if (Number(control?.enabled || 0) !== 1) {
    throw new Error("CloudPilot model service is OFF; owner must enable it through Telegram");
  }
  const provider = await getCloudflareWorkersAIProviderStatus(env, true, now);
  if (!provider.production_eligible || !provider.zero_cost_verified) {
    throw new Error("Cloudflare Workers AI is locked: " + String(provider.reason || "production eligibility unverified"));
  }
  if (!request || request.estimatedCostInr !== 0) {
    throw new Error("Cloudflare Workers AI dispatch blocked: estimated cost must be exactly INR 0");
  }
  if (typeof request.input !== "string" || !request.input.trim()) {
    throw new Error("Cloudflare Workers AI input must be non-empty");
  }
  const systemPrompt = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
  let serializedMetadata;
  try {
    serializedMetadata = JSON.stringify({
      tools: request.tools ?? [],
      responseFormat: request.responseFormat ?? null,
    });
  } catch {
    throw new Error("Cloudflare Workers AI tool and response-format metadata must be serializable");
  }
  const inputBytes = new TextEncoder().encode(systemPrompt + request.input + serializedMetadata).byteLength;
  if (inputBytes > MAX_INPUT_BYTES) throw new Error("Cloudflare Workers AI input exceeds the 8000-byte limit");
  const outputTokens = Number(request.maxOutputTokens);
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > MAX_OUTPUT_TOKENS) {
    throw new Error("Cloudflare Workers AI maxOutputTokens must be between 1 and 4096");
  }
  const limits = {
    maxRequestsPerDay: provider.daily_request_ceiling,
    maxNeuronsPerDay: provider.daily_neuron_ceiling,
  };
  const reservation = {
    day: new Date(now).toISOString().slice(0, 10),
    // UTF-8 bytes are used as a conservative upper-bound token estimate.
    neurons: estimateNeurons(inputBytes, outputTokens),
  };
  if (reservation.neurons > limits.maxNeuronsPerDay) {
    throw new Error("Cloudflare Workers AI request exceeds the per-request zero-cost neuron ceiling");
  }
  await reserveDailyNeurons(env.DB, ownerId, reservation, limits, new Date(now).toISOString());
  const startedAt = Date.now();
  let result;
  try {
    result = await env.AI.run(CLOUDFLARE_WORKERS_AI_MODEL, {
      messages: [
        ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
        { role: "user", content: request.input },
      ],
      max_completion_tokens: outputTokens,
      temperature: 0.2,
      stream: false,
      ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
      ...(Array.isArray(request.tools) ? { tools: request.tools, tool_choice: request.toolChoice || "auto" } : {}),
    });
  } catch (error) {
    // An ambiguous provider outcome is never replayed; retain reserved quota.
    console.warn(JSON.stringify({
      event: "cloudflare_workers_ai_failure",
      model: CLOUDFLARE_WORKERS_AI_MODEL,
      error: String(error?.message || "unknown").slice(0, 180),
      reservation_retained: true,
    }));
    throw new Error("Cloudflare Workers AI request failed; reservation retained and replay blocked");
  }
  const message = result?.choices?.[0]?.message;
  const output = typeof message?.content === "string" ? message.content : "";
  if (!output && !Array.isArray(message?.tool_calls)) {
    throw new Error("Cloudflare Workers AI returned no verifiable completion; reservation retained and replay blocked");
  }
  const usage = result?.usage || {};
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens);
  const outputUsageTokens = Number(usage.completion_tokens ?? usage.output_tokens);
  const usageVerified = Number.isSafeInteger(inputTokens) && inputTokens >= 0
    && Number.isSafeInteger(outputUsageTokens) && outputUsageTokens >= 0;
  const actualNeurons = usageVerified
    ? Math.min(reservation.neurons, estimateNeurons(inputTokens, outputUsageTokens))
    : reservation.neurons;
  await settleDailyNeurons(env.DB, ownerId, reservation, actualNeurons, new Date().toISOString());
  return {
    output,
    provider: CLOUDFLARE_WORKERS_AI_PROVIDER,
    model: result?.model || CLOUDFLARE_WORKERS_AI_MODEL,
    latencyMs: Date.now() - startedAt,
    usage: {
      inputTokens: usageVerified ? inputTokens : null,
      outputTokens: usageVerified ? outputUsageTokens : null,
      estimatedNeurons: actualNeurons,
      exact: usageVerified,
    },
  };
}

export const CLOUDFLARE_WORKERS_AI_LIMITS = Object.freeze({
  maxInputBytes: MAX_INPUT_BYTES,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  maxDailyNeurons: DEFAULT_DAILY_NEURON_CEILING,
  freeDailyNeurons: CLOUDFLARE_WORKERS_AI_FREE_DAILY_NEURONS,
  maxDailyRequests: DEFAULT_DAILY_REQUEST_CEILING,
});
