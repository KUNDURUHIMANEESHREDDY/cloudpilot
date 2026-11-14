import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  completeAnthropic,
  getAnthropicStatus,
  isAnthropicConfigured,
  isAnthropicProductionEligible,
} from "../src/anthropic.mjs";

const migration = readFileSync(new URL("../migrations/0023_anthropic_spend_budget.sql", import.meta.url), "utf8");
const NOW = new Date("2026-11-14T12:00:00.000Z");

function createDb() {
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
  `);
  native.exec(migration);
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

test("Anthropic requires a real production key, exact model, and explicit terms/billing attestation", () => {
  const db = createDb();
  try {
    const configured = env(db);
    assert.equal(isAnthropicConfigured(configured), true);
    assert.equal(isAnthropicProductionEligible(configured), true);
    assert.equal(isAnthropicProductionEligible({
      ...configured, ANTHROPIC_BILLING_AND_TERMS_ATTESTED: undefined,
    }), false);
    assert.equal(isAnthropicConfigured({
      ...configured, ANTHROPIC_MODEL_ID: "another-model",
    }), false);
    assert.equal(isAnthropicConfigured({
      ...configured, ANTHROPIC_API_KEY: "",
    }), false);
    assert.equal(isAnthropicConfigured({
      ...configured, CLOUDPILOT_ENV: "development",
    }), false);
  } finally { db.close(); }
});

test("Anthropic completion uses the pinned Messages API and settles daily plus monthly budgets", async () => {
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

    const daily = await db.prepare("SELECT * FROM inference_quota_daily").first();
    assert.equal(daily.requests_reserved, 0);
    assert.equal(daily.requests_used, 1);
    assert.equal(daily.tokens_reserved, 0);
    assert.equal(daily.tokens_used, 21);

    const monthly = await db.prepare("SELECT * FROM inference_spend_monthly").first();
    assert.equal(monthly.requests_reserved, 0);
    assert.equal(monthly.requests_used, 1);
    assert.equal(monthly.cost_reserved_micros, 0);
    assert.equal(monthly.cost_used_micros, 114);

    const status = await getAnthropicStatus(configured);
    assert.equal(status.status, "ready");
    assert.equal(status.production_eligible, true);
    assert.equal(status.monthly_requests_reserved_and_used, 1);
    assert.equal(status.monthly_reserved_and_used_usd, 0.000114);
    assert.equal(status.monthly_budget_usd, 5);
  } finally { db.close(); }
});

test("monthly cost budget rejects a request before reaching Anthropic and releases the daily reservation", async () => {
  const db = createDb();
  try {
    const configured = env(db, { ANTHROPIC_MAX_MONTHLY_COST_CENTS: "1" });
    let calls = 0;
    await assert.rejects(
      completeAnthropic(configured, {
        input: "Please plan a multi-step task.",
        maxOutputTokens: 4096,
      }, {
        now: NOW,
        fetch: async () => { calls++; return successfulResponse(); },
      }),
      /single-request reservation exceeds the configured monthly spend budget/
    );
    assert.equal(calls, 0);
    const daily = await db.prepare("SELECT * FROM inference_quota_daily").first();
    assert.equal(daily, null, "the one-request budget preflight blocks before reserving daily quota");
    const monthly = await db.prepare("SELECT * FROM inference_spend_monthly").first();
    assert.equal(monthly, null);
  } finally { db.close(); }
});

test("ambiguous transport errors are never retried and preserve spend reservations", async () => {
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
    const daily = await db.prepare("SELECT * FROM inference_quota_daily").first();
    assert.equal(daily.requests_reserved, 1);
    const monthly = await db.prepare("SELECT * FROM inference_spend_monthly").first();
    assert.equal(monthly.requests_reserved, 1);
    assert.ok(monthly.cost_reserved_micros > 0);
  } finally { db.close(); }
});

test("Anthropic 429 errors are not retried and retain the conservative reservation", async () => {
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
    const monthly = await db.prepare("SELECT * FROM inference_spend_monthly").first();
    assert.equal(monthly.requests_reserved, 1);
  } finally { db.close(); }
});

test("the selected Anthropic adapter refuses an unverified API key before any network call", async () => {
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
