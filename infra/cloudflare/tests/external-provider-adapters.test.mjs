import test from "node:test";
import assert from "node:assert/strict";
import { completeModel, isModelProviderConfigured, getRegisteredModelProviderCatalog } from "../src/model-provider.mjs";

function fakeDb() {
  return {
    prepare() {
      return {
        bind() {
          return {
            first: async () => ({ ok: 1 }),
            run: async () => ({ success: true }),
          };
        },
      };
    },
  };
}
function baseEnv(provider, prefix, model) {
  return {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: provider,
    CLOUDPILOT_MODEL_ID: model,
    [prefix + "_MODEL_ID"]: model,
    [prefix + "_API_KEY"]: "test-provider-key-not-a-real-secret",
    [prefix + "_INPUT_MICRO_USD_PER_TOKEN"]: "10",
    [prefix + "_OUTPUT_MICRO_USD_PER_TOKEN"]: "20",
    [prefix + "_MAX_INPUT_BYTES"]: "4000",
    [prefix + "_MAX_OUTPUT_TOKENS"]: "128",
    [prefix + "_MAX_TOKENS_PER_DAY"]: "10000",
    [prefix + "_MAX_REQUESTS_PER_DAY"]: "20",
    [prefix + "_MAX_MONTHLY_COST_CENTS"]: "500",
    [prefix + "_MAX_REQUESTS_PER_MONTH"]: "100",
    [prefix + "_TIMEOUT_MS"]: "10000",
    [provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_BILLING_AND_TERMS_ATTESTED"]:
      provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_COMMERCIAL_PRODUCTION_CONFIRMED_V1",
    DB: fakeDb(),
  };
}

test("all implemented external providers are registered but NVIDIA remains development-only", () => {
  const rows = new Map(getRegisteredModelProviderCatalog().map((item) => [item.id, item]));
  for (const id of ["anthropic", "openai", "google-gemini", "openrouter", "custom-openai-compatible", "nvidia-nim"]) {
    assert.equal(rows.get(id).adapter_status, "registered", id);
  }
  assert.equal(rows.get("nvidia-nim").production_restriction, "developer-preview-is-not-production-entitlement");
});

test("OpenAI-compatible adapter enforces attestation, exact model, and budget ledger before inference", async () => {
  const env = baseEnv("openai", "OPENAI", "gpt-4.1-mini");
  assert.equal(isModelProviderConfigured(env), true);
  let calls = 0;
  const result = await completeModel(env, { input: "hello", systemPrompt: "Be concise", maxOutputTokens: 64 }, {
    fetch: async (url, init) => {
      calls += 1;
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(init.headers.authorization, "Bearer " + env.OPENAI_API_KEY);
      assert.equal(init.redirect, "error");
      return new Response(JSON.stringify({
        model: "gpt-4.1-mini",
        choices: [{ message: { content: "world" } }],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.output, "world");
  assert.equal(result.provider, "openai");
  assert.equal(result.usage.inputTokens, 8);
  assert.equal(result.usage.outputTokens, 2);
  assert.ok(result.usage.costMicros > 0);

  const unverified = { ...env, OPENAI_BILLING_AND_TERMS_ATTESTED: "" };
  assert.equal(isModelProviderConfigured(unverified), false);
  await assert.rejects(completeModel(unverified, { input: "do not send" }, {
    fetch: async () => { throw new Error("must not call provider"); },
  }), /No configured, production-eligible/);
});

test("OpenRouter uses its pinned origin and compatible response contract", async () => {
  const env = baseEnv("openrouter", "OPENROUTER", "openai/gpt-4.1-mini");
  const result = await completeModel(env, { input: "test", maxOutputTokens: 32 }, {
    fetch: async (url, init) => {
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      assert.equal(init.headers["X-Title"], "CloudPilot");
      return new Response(JSON.stringify({
        model: "openai/gpt-4.1-mini",
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }), { status: 200 });
    },
  });
  assert.equal(result.output, "ok");
  assert.equal(result.provider, "openrouter");
});

test("custom compatible endpoints require HTTPS and an exact owner host allowlist", async () => {
  const env = baseEnv("custom-openai-compatible", "CUSTOM_OPENAI_COMPATIBLE", "local-model");
  env.CUSTOM_OPENAI_COMPATIBLE_BASE_URL = "https://models.example.net/v1";
  env.CUSTOM_OPENAI_COMPATIBLE_ALLOWED_HOSTS = "models.example.net";
  const result = await completeModel(env, { input: "test", maxOutputTokens: 32 }, {
    fetch: async (url) => {
      assert.equal(url, "https://models.example.net/v1/chat/completions");
      return new Response(JSON.stringify({
        model: "local-model",
        choices: [{ message: { content: "custom-ok" } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }), { status: 200 });
    },
  });
  assert.equal(result.output, "custom-ok");
  const blocked = { ...env, CUSTOM_OPENAI_COMPATIBLE_ALLOWED_HOSTS: "attacker.example.net" };
  assert.equal(isModelProviderConfigured(blocked), false);
});

test("Gemini adapter uses x-goog-api-key, native generateContent and verifiable usage", async () => {
  const env = baseEnv("google-gemini", "GOOGLE_GEMINI", "gemini-2.5-flash");
  const result = await completeModel(env, { input: "hello", systemPrompt: "Be concise", maxOutputTokens: 64 }, {
    fetch: async (url, init) => {
      assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
      assert.equal(init.headers["x-goog-api-key"], env.GOOGLE_GEMINI_API_KEY);
      const body = JSON.parse(init.body);
      assert.equal(body.systemInstruction.parts[0].text, "Be concise");
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "gemini-ok" }] } }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 },
      }), { status: 200 });
    },
  });
  assert.equal(result.output, "gemini-ok");
  assert.equal(result.provider, "google-gemini");
  assert.equal(result.usage.inputTokens, 9);
  assert.equal(result.usage.outputTokens, 3);
});

test("ambiguous external provider transport failures retain reservations and are never retried", async () => {
  const env = baseEnv("openai", "OPENAI", "gpt-4.1-mini");
  let calls = 0;
  await assert.rejects(completeModel(env, { input: "test", maxOutputTokens: 32 }, {
    fetch: async () => { calls += 1; throw new Error("socket reset"); },
  }), /ambiguous.*no retry attempted/i);
  assert.equal(calls, 1);
});
