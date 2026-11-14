import test from "node:test";
import assert from "node:assert/strict";
import {
  CLOUDFLARE_WORKERS_AI_MODEL,
  completeCloudflareWorkersAI,
  getCloudflareWorkersAIProviderStatus,
  isCloudflareWorkersAIConfigured,
  verifyCloudflareWorkersAIFreePlan,
} from "../src/cloudflare-workers-ai.mjs";

const now = Date.parse("2026-11-14T08:40:00.000Z");
const verifiedAt = "2026-11-14T08:00:00.000Z";

function makeEnv(overrides = {}) {
  return {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_WORKERS_AI_ENABLED: "true",
    CLOUDPILOT_WORKERS_AI_MODEL: CLOUDFLARE_WORKERS_AI_MODEL,
    CLOUDPILOT_WORKERS_AI_BILLING_PLAN: "workers_free",
    CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT: verifiedAt,
    TELEGRAM_OWNER_ID: "owner-test",
    AI: { run: async () => ({ choices: [{ message: { content: "ok" } },], usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
    DB: { prepare() { throw new Error("Unexpected D1 access in this test"); } },
    ...overrides,
  };
}

test("Workers AI production configuration requires a fresh explicit Workers Free verification", () => {
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv(), now), true);
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({
    CLOUDPILOT_WORKERS_AI_BILLING_PLAN: "workers_paid",
  }), now), false);
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({
    CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT: "2026-09-01T00:00:00.000Z",
  }), now), false);
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({
    CLOUDPILOT_WORKERS_AI_FREE_TIER_VERIFIED_AT: "2026-11-14T09:00:00.000Z",
  }), now), false);
});

test("Workers AI production configuration pins the reviewed model and required bindings", () => {
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({
    CLOUDPILOT_WORKERS_AI_MODEL: "@cf/other/model",
  }), now), false);
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({ AI: undefined }), now), false);
  assert.equal(isCloudflareWorkersAIConfigured(makeEnv({ TELEGRAM_OWNER_ID: "" }), now), false);
});

test("Workers AI registry status fails closed when D1 has no verified registry row", async () => {
  const status = await getCloudflareWorkersAIProviderStatus(makeEnv({
    DB: { prepare() { const stmt = { bind() { return stmt; }, async first() { return null; } }; return stmt; } },
  }), false, now);
  assert.equal(status.status, "disabled");
  assert.equal(status.production_eligible, false);
  assert.equal(status.reason, "provider_registry_entry_missing");
});

test("paid plan is blocked before calling the Workers AI binding", async () => {
  let inferenceCalls = 0;
  const env = makeEnv({
    CLOUDPILOT_WORKERS_AI_BILLING_PLAN: "workers_paid",
    AI: { run: async () => { inferenceCalls += 1; throw new Error("must not run"); } },
    DB: { prepare() { throw new Error("must not query D1"); } },
  });
  await assert.rejects(
    completeCloudflareWorkersAI(env, { input: "hello", maxOutputTokens: 10, estimatedCostInr: 0 }, { now }),
    /fresh Workers Free verification is missing/,
  );
  assert.equal(inferenceCalls, 0);
});

test("registry eligibility enforces the free plan and independent daily neuron/request caps", async () => {
  const row = {
    provider: "cloudflare-workers-ai",
    model_id: CLOUDFLARE_WORKERS_AI_MODEL,
    allowed_environment: "production",
    enabled: 1,
    billing_plan: "workers_free",
    entitlement_status: "workers_free_verified",
    max_daily_neurons: 8000,
    max_requests_per_day: 100,
    max_cost_microunits: 0,
    verified_at: verifiedAt,
  };
  const env = makeEnv({
    DB: { prepare(sql) { const stmt = { bind() { return stmt; }, async first() {
      assert.match(sql, /cloudflare_workers_ai_provider_registry/);
      return row;
    } }; return stmt; } },
  });
  const status = await getCloudflareWorkersAIProviderStatus(env, true, now);
  assert.equal(status.production_eligible, true);
  assert.equal(status.zero_cost_verified, true);
  assert.equal(status.daily_neuron_ceiling, 8000);
  assert.equal(status.daily_request_ceiling, 100);
});

test("positive estimated cost is rejected before quota reservation or inference", async () => {
  const row = {
    provider: "cloudflare-workers-ai",
    model_id: CLOUDFLARE_WORKERS_AI_MODEL,
    allowed_environment: "production",
    enabled: 1,
    billing_plan: "workers_free",
    entitlement_status: "workers_free_verified",
    max_daily_neurons: 8000,
    max_requests_per_day: 100,
    max_cost_microunits: 0,
    verified_at: verifiedAt,
  };
  let inferenceCalls = 0;
  let reservationCalls = 0;
  const env = makeEnv({
    AI: { run: async () => { inferenceCalls += 1; return {}; } },
    DB: { prepare(sql) {
      const stmt = { bind() { return stmt; }, async first() {
        if (sql.includes("nvidia_runtime_control")) return { enabled: 1 };
        if (sql.includes("cloudflare_workers_ai_provider_registry")) return row;
        if (sql.includes("cloudflare_workers_ai_quota_daily")) reservationCalls += 1;
        return null;
      } };
      return stmt;
    } },
  });
  await assert.rejects(
    completeCloudflareWorkersAI(env, { input: "hello", maxOutputTokens: 10, estimatedCostInr: 1 }, { now }),
    /estimated cost must be exactly INR 0/,
  );
  assert.equal(reservationCalls, 0);
  assert.equal(inferenceCalls, 0);
});


test("free-plan verification stores the attested timestamp, not the later invocation time", async () => {
  let boundValues;
  const env = makeEnv({
    DB: {
      prepare(sql) {
        assert.match(sql, /INSERT INTO cloudflare_workers_ai_provider_registry/);
        const statement = {
          bind(...values) { boundValues = values; return statement; },
          async run() { return { success: true }; },
        };
        return statement;
      },
    },
  });
  const invokedAt = new Date(now);
  const result = await verifyCloudflareWorkersAIFreePlan(env, invokedAt);
  assert.equal(result.ok, true);
  assert.equal(boundValues[2], verifiedAt);
  assert.equal(boundValues[3], invokedAt.toISOString());
  assert.equal(boundValues[4], invokedAt.toISOString());
});

test("tool and response-format metadata count toward the 8000-byte input bound", async () => {
  const row = {
    provider: "cloudflare-workers-ai",
    model_id: CLOUDFLARE_WORKERS_AI_MODEL,
    allowed_environment: "production",
    enabled: 1,
    billing_plan: "workers_free",
    entitlement_status: "workers_free_verified",
    max_daily_neurons: 8000,
    max_requests_per_day: 100,
    max_cost_microunits: 0,
    verified_at: verifiedAt,
  };
  let inferenceCalls = 0;
  let quotaQueries = 0;
  const env = makeEnv({
    AI: { run: async () => { inferenceCalls += 1; return {}; } },
    DB: {
      prepare(sql) {
        if (sql.includes("cloudflare_workers_ai_quota_daily")) quotaQueries += 1;
        const statement = {
          bind() { return statement; },
          async first() {
            if (sql.includes("nvidia_runtime_control")) return { enabled: 1 };
            if (sql.includes("cloudflare_workers_ai_provider_registry")) return row;
            return null;
          },
        };
        return statement;
      },
    },
  });
  await assert.rejects(
    completeCloudflareWorkersAI(env, {
      input: "x",
      tools: [{ type: "function", function: { name: "large_tool", description: "x".repeat(8100) } }],
      maxOutputTokens: 10,
      estimatedCostInr: 0,
    }, { now }),
    /exceeds the 8000-byte limit/,
  );
  assert.equal(quotaQueries, 0);
  assert.equal(inferenceCalls, 0);
});
