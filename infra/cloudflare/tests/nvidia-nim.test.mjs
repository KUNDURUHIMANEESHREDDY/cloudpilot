import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  completeNvidiaNim,
  getNvidiaNimModels,
  getNvidiaNimReadiness,
  isNvidiaNimDeveloperAccessConfirmed,
  isNvidiaNimZeroCostConfirmed,
  isNvidiaNimConfigured,
  getNvidiaNimLimits,
  NVIDIA_NIM_LIMITS
} from "../src/nvidia-nim.mjs";

const now = Date.parse("2026-11-10T12:00:00.000Z");
const validEnv = {
  CLOUDPILOT_ENV: "development",
  NVIDIA_NIM_FREE_TIER_VERIFIED_AT: "2026-11-10T11:00:00.000Z",
  NVIDIA_NIM_ZERO_COST_LIMIT_INR: "0",
  NVIDIA_NIM_FALLBACK_MODELS: "",
  NVIDIA_NIM_API_KEY: "test",
  NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
  NVIDIA_NIM_EXECUTION_ENABLED: "true",
  TELEGRAM_OWNER_ID: "owner",
  DB: { prepare() { throw new Error("must not reach D1 in blocked tests"); } }
};

const request = { input: "hello", maxOutputTokens: 100, estimatedCostInr: 0 };

test("pins every inference to Step 5 Preview and rejects alternate models or fallbacks", () => {
  assert.deepEqual(getNvidiaNimModels(validEnv), ["stepfun-ai/step-5-preview"]);
  assert.throws(() => getNvidiaNimModels({ ...validEnv, NVIDIA_NIM_MODEL: "z-ai/glm-5-3-flash" }), /locked to NVIDIA NIM stepfun-ai\/step-5-preview/);
  assert.throws(() => getNvidiaNimModels({ ...validEnv, NVIDIA_NIM_FALLBACK_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b" }), /alternate models and fallbacks are disabled/);
});

test("accepts a fresh Developer Program marker for private development access", () => {
  assert.equal(isNvidiaNimDeveloperAccessConfirmed(validEnv, now), true);
});

test("requires a fresh Developer Program access attestation", () => {
  assert.equal(isNvidiaNimDeveloperAccessConfirmed(validEnv, now), true);
  assert.equal(isNvidiaNimDeveloperAccessConfirmed({
    ...validEnv,
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: "2026-09-01T00:00:00.000Z"
  }, now), false);
});

test("requires independently verified zero-cost account terms and a zero INR ceiling", () => {
  assert.equal(isNvidiaNimZeroCostConfirmed(validEnv, now), true);
  assert.equal(isNvidiaNimZeroCostConfirmed({
    ...validEnv,
    NVIDIA_NIM_ZERO_COST_LIMIT_INR: "1"
  }, now), false);

});

test("readiness reports the exact blocking reason and never infers readiness from a secret alone", () => {
  const readiness = getNvidiaNimReadiness({
    NVIDIA_NIM_API_KEY: "present",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
    NVIDIA_NIM_EXECUTION_ENABLED: "true"
  }, true, now);
  assert.equal(readiness.status, "disabled");
  assert.equal(readiness.reason, "developer_access_unverified");
  assert.equal(readiness.configured, false);
});

test("readiness remains disabled until the runtime switch is enabled", () => {
  const readiness = getNvidiaNimReadiness(validEnv, false, now);
  assert.equal(readiness.status, "disabled");
  assert.equal(readiness.reason, "runtime_disabled");
});

test("reports ready only when entitlement, zero-cost terms, configuration, flags and runtime are all verified", () => {
  const readiness = getNvidiaNimReadiness(validEnv, true, now);
  assert.equal(readiness.status, "ready");
  assert.equal(readiness.reason, null);
  assert.equal(readiness.developer_access_verified, true);
  assert.equal(readiness.zero_cost_verified, true);
});

test("enforces conservative configurable daily request and token caps", () => {
  assert.equal(NVIDIA_NIM_LIMITS.maxRequestsPerDay, 10);
  assert.equal(NVIDIA_NIM_LIMITS.maxTokensPerDay, 20000);
  assert.deepEqual(getNvidiaNimLimits({
    NVIDIA_NIM_MAX_REQUESTS_PER_DAY: "4",
    NVIDIA_NIM_MAX_TOKENS_PER_DAY: "8000"
  }), {
    maxRequestsPerDay: 4,
    maxTokensPerDay: 8000,
    maxInputBytes: 8000,
    maxOutputTokens: 4096,
    defaultTimeoutMs: 15000,
    maxTimeoutMs: 120000
  });
  assert.throws(() => getNvidiaNimLimits({ NVIDIA_NIM_MAX_REQUESTS_PER_DAY: "0" }), /must be between 1 and 1000/);
  assert.throws(() => getNvidiaNimLimits({ NVIDIA_NIM_MAX_TOKENS_PER_DAY: "1000001" }), /must be between 1 and 1000000/);
  assert.equal(NVIDIA_NIM_LIMITS.maxInputBytes, 8000);
  assert.equal(NVIDIA_NIM_LIMITS.maxOutputTokens, 4096);
  assert.equal(NVIDIA_NIM_LIMITS.maxTimeoutMs, 120000);
});

test("accepts a two-minute streaming deadline and rejects values above the queue-safe maximum", () => {
  assert.equal(isNvidiaNimConfigured({ ...validEnv, NVIDIA_NIM_TIMEOUT_MS: "120000" }, now), true);
  assert.equal(isNvidiaNimConfigured({ ...validEnv, NVIDIA_NIM_TIMEOUT_MS: "120001" }, now), false);
});

test("owner runtime control OFF blocks inference before any provider request", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("must not be called"); };
  const db = {
    prepare() {
      const statement = {
        bind() { return statement; },
        async first() { return { enabled: 0 }; }
      };
      return statement;
    }
  };
  try {
    await assert.rejects(
      completeNvidiaNim({ ...validEnv, DB: db }, request),
      /NVIDIA NIM service is OFF/
    );
    assert.equal(fetchCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("blocks inference before network access when production entitlement is absent", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("must not be called"); };
  try {
    await assert.rejects(
      completeNvidiaNim({
        NVIDIA_NIM_API_KEY: "test",
        NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
        TELEGRAM_OWNER_ID: "owner",
        DB: {}
      }, request),
      /Developer Program access verification is required/
    );
    assert.equal(fetchCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});




test("production cannot treat Developer Program preview access as production entitlement", () => {
  const productionEnv = { ...validEnv, CLOUDPILOT_ENV: "production" };
  const readiness = getNvidiaNimReadiness(productionEnv, true, now);
  assert.equal(readiness.status, "disabled");
  assert.equal(readiness.configured, false);
  assert.equal(readiness.runtime_enabled, true);
  assert.equal(readiness.developer_access_verified, true);
  assert.equal(readiness.zero_cost_verified, false);
  assert.equal(readiness.production_eligible, false);
  assert.equal(readiness.billing_mode, "developer_program_preview_not_production_eligible");
  assert.equal(readiness.reason, "production_entitlement_unverified");
  assert.equal(isNvidiaNimZeroCostConfirmed(productionEnv, now), false);
  assert.equal(isNvidiaNimConfigured(productionEnv, now), false);
});

test("production preview inference is blocked before any provider network request", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("Production preview request must never reach NVIDIA");
  };
  try {
    await assert.rejects(
      completeNvidiaNim({
        ...validEnv,
        CLOUDPILOT_ENV: "production",
        DB: {
          prepare() {
            const statement = {
              bind() { return statement; },
              async first() { return { enabled: 1 }; }
            };
            return statement;
          }
        }
      }, request),
      /not production-eligible/
    );
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("D1 provider registry blocks development inference until its explicit verification row is enabled", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("registry gate must block before network access"); };
  const db = {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled: 1 };
          if (sql.includes("FROM nvidia_provider_registry")) return {
            provider: "nvidia-nim", endpoint: "https://integrate.api.nvidia.com",
            model_id: "stepfun-ai/step-5-preview", credential_binding: "NVIDIA_NIM_API_KEY",
            allowed_environment: "development", enabled: 0, production_eligible: 0,
            entitlement_status: "unverified", max_requests_per_day: 10,
            max_tokens_per_day: 20000, max_cost_microunits: 0
          };
          return null;
        }
      };
      return statement;
    }
  };
  try {
    await assert.rejects(
      completeNvidiaNim({ ...validEnv, DB: db }, request),
      /provider registry is not enabled for verified development/
    );
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("daily quota cap is enforced atomically before a second NVIDIA request", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE nvidia_runtime_control (owner_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
    INSERT INTO nvidia_runtime_control (owner_id, enabled) VALUES ('owner', 1);
    CREATE TABLE nvidia_provider_registry (
      provider TEXT NOT NULL, endpoint TEXT NOT NULL, model_id TEXT NOT NULL,
      credential_binding TEXT NOT NULL, allowed_environment TEXT NOT NULL,
      enabled INTEGER NOT NULL, production_eligible INTEGER NOT NULL,
      entitlement_status TEXT NOT NULL, max_requests_per_day INTEGER NOT NULL,
      max_tokens_per_day INTEGER NOT NULL, max_cost_microunits INTEGER NOT NULL
    );
    INSERT INTO nvidia_provider_registry VALUES (
      'nvidia-nim','https://integrate.api.nvidia.com','stepfun-ai/step-5-preview',
      'NVIDIA_NIM_API_KEY','development',1,0,'developer_preview_verified',10,20000,0
    );
    CREATE TABLE inference_quota_daily (
      quota_date TEXT NOT NULL,
      provider TEXT NOT NULL,
      requests_reserved INTEGER NOT NULL,
      requests_used INTEGER NOT NULL,
      tokens_reserved INTEGER NOT NULL,
      tokens_used INTEGER NOT NULL,
      max_requests INTEGER NOT NULL,
      max_tokens INTEGER NOT NULL,
      cost_microunits INTEGER NOT NULL,
      max_cost_microunits INTEGER NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (quota_date, provider)
    );
  `);
  const DB = {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; }
      };
    }
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (_url, init) => {
    fetchCalls++;
    assert.equal(JSON.parse(init.body).reasoning_effort, "low");
    const chunks = [
      'data: {"model":"stepfun-ai/step-5-preview","choices":[{"delta":{"content":"ok"}}]}',
      'data: {"model":"stepfun-ai/step-5-preview","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}',
      "data: [DONE]",
      ""
    ].join("\n");
    return new Response(chunks, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const env = {
    ...validEnv,
    DB,
    NVIDIA_NIM_MAX_REQUESTS_PER_DAY: "1",
    NVIDIA_NIM_MAX_TOKENS_PER_DAY: "1000"
  };
  try {
    const first = await completeNvidiaNim(env, request);
    assert.equal(first.output, "ok");
    assert.equal(fetchCalls, 1);
    await assert.rejects(completeNvidiaNim(env, request), /quota is paused or unavailable/);
    assert.equal(fetchCalls, 1, "quota exhaustion must block before contacting NVIDIA");
    const row = sqlite.prepare("SELECT requests_used, tokens_used, max_requests, max_tokens FROM inference_quota_daily").get();
    assert.equal(row.requests_used, 1);
    assert.equal(row.tokens_used, 3);
    assert.equal(row.max_requests, 1);
    assert.equal(row.max_tokens, 1000);
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});
