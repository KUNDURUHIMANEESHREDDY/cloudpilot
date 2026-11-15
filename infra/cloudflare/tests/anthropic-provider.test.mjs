import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  completeAnthropic,
  getAnthropicLimits,
  getAnthropicStatus,
  isAnthropicConfigured,
  isAnthropicProductionEligible,
} from "../src/anthropic.mjs";

const spendMigration = readFileSync(new URL("../migrations/0023_anthropic_spend_budget.sql", import.meta.url), "utf8");
const usageMigration = readFileSync(new URL("../migrations/0024_uncapped_provider_usage_ledger.sql", import.meta.url), "utf8");
const NOW = new Date("2026-11-14T12:00:00.000Z");

function createDb({ legacyUsage = false } = {}) {
  const native = new DatabaseSync(":memory:");
  native.exec(`
    CREATE TABLE inference_quota_daily (
      quota_date TEXT NOT NULL, provider TEXT NOT NULL,
      requests_reserved INTEGER NOT NULL DEFAULT 0,
      requests_used INTEGER NOT NULL DEFAULT 0,
      tokens_reserved INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      max_requests INTEGER NOT NULL DEFAULT 10,
      max_tokens INTEGER NOT NULL DEFAULT 10000,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL,
      PRIMARY KEY(quota_date, provider)
    );
    CREATE TABLE nvidia_provider_registry (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      model_id TEXT NOT NULL,
      credential_binding TEXT NOT NULL,
      allowed_environment TEXT NOT NULL DEFAULT 'development',
      enabled INTEGER NOT NULL DEFAULT 0,
      production_eligible INTEGER NOT NULL DEFAULT 0,
      entitlement_status TEXT NOT NULL DEFAULT 'unverified',
      max_requests_per_day INTEGER NOT NULL DEFAULT 10,
      max_tokens_per_day INTEGER NOT NULL DEFAULT 20000,
      max_cost_microunits INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(provider, model_id)
    );
    CREATE INDEX idx_nvidia_provider_registry_enabled
      ON nvidia_provider_registry(enabled, allowed_environment);
  `);
  native.exec(spendMigration);
  if (legacyUsage) {
    native.prepare(`
      INSERT INTO inference_quota_daily
        (quota_date,provider,requests_reserved,requests_used,tokens_reserved,tokens_used,max_requests,max_tokens,status,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run("2026-11-14","anthropic:claude-sonnet-5-5",0,7,0,200,25,40000,"active","2026-11-14T11:00:00.000Z");
    native.prepare(`
      INSERT INTO inference_spend_monthly
        (usage_month,provider,requests_reserved,requests_used,cost_reserved_micros,cost_used_micros,max_requests,max_cost_micros,status,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run("2026-11","anthropic",0,7,0,123456,100,5000000,"active","2026-11-14T11:00:00.000Z");
  }
  native.exec(usageMigration);
  return {
    prepare(sql) {
      const statement = native.prepare(sql);
      let values = [];
      const bound = {
        bind(...args) { values = args; return bound; },
        async first() { return statement.get(...values) || null; },
        async all() { return { results: statement.all(...values) }; },
        async run() { return statement.run(...values); },
      };
      return bound;
    },
    close() { native.close(); },
  };
}

function env(db, extra = {}) {
  return {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: "anthropic",
    CLOUDPILOT_MODEL_ID: "claude-sonnet-5-5",
    ANTHROPIC_MODEL_ID: "claude-sonnet-5-5",
    ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
    ANTHROPIC_BILLING_AND_TERMS_ATTESTED: "ANTHROPIC_COMMERCIAL_PRODUCTION_CONFIRMED_V1",
    DB: db,
    ...extra,
  };
}

function successfulResponse(inputTokens = 12, outputTokens = 9) {
  return new Response(JSON.stringify({
    type: "message",
    id: "msg_test",
    model: "claude-sonnet-5-5",
    role: "assistant",
    content: [{ type: "text", text: "ANTHROPIC_OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  }), { status: 200, headers: { "content-type": "application/json" } });
}


test("migration 0024 preserves historical spend and counts once across provider/model keys", async () => {
  const db = createDb({ legacyUsage: true });
  try {
    const totals = await db.prepare(
      "SELECT SUM(request_count) AS requests, SUM(cost_micros) AS cost FROM inference_usage_events WHERE usage_month=? AND provider IN (?,?)"
    ).bind("2026-11","anthropic","anthropic:claude-sonnet-5-5").first();
    assert.equal(totals.requests, 7);
    assert.equal(totals.cost, 123456);
    const retired = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('inference_quota_daily','inference_spend_monthly')"
    ).all();
    assert.deepEqual(retired.results, []);
    const columns = await db.prepare("PRAGMA table_info(nvidia_provider_registry)").all();
    assert.equal(columns.results.some((column) => column.name === "max_requests_per_day"), false);
    assert.equal(columns.results.some((column) => column.name === "max_tokens_per_day"), false);
    assert.equal(columns.results.some((column) => column.name === "max_cost_microunits"), false);
  } finally { db.close(); }
});

test("Anthropic requires a production key, exact model, and explicit terms/billing attestation", () => {
  const db = createDb();
  try {
    const configured = env(db);
    assert.equal(isAnthropicConfigured(configured), true);
    assert.equal(isAnthropicProductionEligible(configured), true);
    assert.equal(isAnthropicProductionEligible({
      ...configured, ANTHROPIC_BILLING_AND_TERMS_ATTESTED: undefined,
    }), false);
    assert.equal(isAnthropicConfigured({ ...configured, ANTHROPIC_MODEL_ID: "another-model" }), false);
    assert.equal(isAnthropicConfigured({ ...configured, ANTHROPIC_API_KEY: "" }), false);
    assert.equal(isAnthropicConfigured({ ...configured, CLOUDPILOT_ENV: "development" }), false);
  } finally { db.close(); }
});

test("Anthropic completion uses its pinned Messages API and records measured usage", async () => {
  const db = createDb();
  try {
    const configured = env(db);
    let calls = 0;
    const result = await completeAnthropic(configured, {
      systemPrompt: "You are CloudPilot.",
      input: "Return one acknowledgement.",
      maxOutputTokens: 32,
    }, {
      now: NOW,
      fetch: async (url, options) => {
        calls++;
        assert.equal(url, "https://api.anthropic.com/v1/messages");
        assert.equal(options.method, "POST");
        assert.equal(options.headers["x-api-key"], configured.ANTHROPIC_API_KEY);
        assert.equal(options.headers["anthropic-version"], "2026-10-21");
        const body = JSON.parse(options.body);
        assert.equal(body.model, "claude-sonnet-5-5");
        assert.equal(body.max_tokens, 32);
        assert.equal(body.system, "You are CloudPilot.");
        assert.equal(body.messages[0].content, "Return one acknowledgement.");
        return successfulResponse(12, 9);
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.output, "ANTHROPIC_OK");
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-5-5");
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 9, costMicros: 114 });

    const event = await db.prepare("SELECT * FROM inference_usage_events").first();
    assert.equal(event.provider, "anthropic:claude-sonnet-5-5");
    assert.equal(event.request_count, 1);
    assert.equal(event.token_count, 21);
    assert.equal(event.cost_micros, 114);

    const status = await getAnthropicStatus(configured);
    assert.equal(status.status, "ready");
    assert.equal(status.production_eligible, true);
    assert.equal(status.budget_mode, "unlimited");
    assert.equal(status.monthly_requests_reserved_and_used, 1);
    assert.equal(status.monthly_reserved_and_used_usd, 0.000114);
    assert.equal(status.monthly_budget_usd, null);
    assert.equal(status.monthly_request_limit, null);
    assert.equal(status.daily_request_limit, null);
    assert.equal(status.daily_token_limit, null);
  } finally { db.close(); }
});

test("legacy spend and request quota environment values no longer block Anthropic requests", async () => {
  const db = createDb();
  try {
    const configured = env(db, {
      ANTHROPIC_MAX_MONTHLY_COST_CENTS: "1",
      ANTHROPIC_MAX_REQUESTS_PER_MONTH: "1",
      ANTHROPIC_MAX_REQUESTS_PER_DAY: "1",
      ANTHROPIC_MAX_TOKENS_PER_DAY: "1",
    });
    assert.deepEqual(getAnthropicLimits(configured), {
      inputBytes: 16000, outputTokens: 4096, timeoutMs: 30000,
    });
    let calls = 0;
    for (let i = 0; i < 3; i++) {
      const result = await completeAnthropic(configured, {
        input: "One more accepted request " + i,
        maxOutputTokens: 32,
      }, {
        now: NOW,
        fetch: async () => { calls++; return successfulResponse(12, 9); },
      });
      assert.equal(result.output, "ANTHROPIC_OK");
    }
    assert.equal(calls, 3);
    const aggregate = await db.prepare(
      "SELECT SUM(request_count) AS requests, SUM(token_count) AS tokens, SUM(cost_micros) AS cost FROM inference_usage_events"
    ).first();
    assert.equal(aggregate.requests, 3);
    assert.equal(aggregate.tokens, 63);
    assert.equal(aggregate.cost, 342);
  } finally { db.close(); }
});

test("ambiguous transport errors are never retried and do not invent usage", async () => {
  const db = createDb();
  try {
    let calls = 0;
    await assert.rejects(
      completeAnthropic(env(db), { input: "Check provider reachability.", maxOutputTokens: 64 }, {
        now: NOW,
        fetch: async () => { calls++; throw new Error("network interrupted"); },
      }),
      /outcome is ambiguous.*no retry attempted/
    );
    assert.equal(calls, 1);
    const row = await db.prepare("SELECT COUNT(*) AS count FROM inference_usage_events").first();
    assert.equal(row.count, 0);
  } finally { db.close(); }
});

test("Anthropic provider 429 responses are not retried", async () => {
  const db = createDb();
  try {
    let calls = 0;
    await assert.rejects(
      completeAnthropic(env(db), { input: "No retry.", maxOutputTokens: 64 }, {
        now: NOW,
        fetch: async () => { calls++; return new Response("{}", { status: 429 }); },
      }),
      /HTTP 429.*no retry attempted/
    );
    assert.equal(calls, 1);
    const row = await db.prepare("SELECT COUNT(*) AS count FROM inference_usage_events").first();
    assert.equal(row.count, 0);
  } finally { db.close(); }
});

test("the Anthropic adapter blocks requests without the explicit billing attestation", async () => {
  const db = createDb();
  try {
    let calls = 0;
    await assert.rejects(
      completeAnthropic({
        ...env(db),
        ANTHROPIC_BILLING_AND_TERMS_ATTESTED: "",
      }, { input: "Do not send.", maxOutputTokens: 16 }, {
        fetch: async () => { calls++; throw new Error("must not run"); },
      }),
      /Commercial Terms and billing attestation are required/
    );
    assert.equal(calls, 0);
  } finally { db.close(); }
});
