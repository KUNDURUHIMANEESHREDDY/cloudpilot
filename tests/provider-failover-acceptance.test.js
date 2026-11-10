import test from "node:test";
import assert from "node:assert/strict";
import { NvidiaNimProvider } from "../dist/packages/providers/src/nvidia-nim.js";
import { OpenAICompatibleProvider } from "../dist/packages/providers/src/openai-compatible.js";
import { ProviderRouter } from "../dist/packages/providers/src/router.js";

const request = {
  input: "Verify provider failover.",
  systemPrompt: "Be concise.",
  maxOutputTokens: 64,
  estimatedCostInr: 0
};

function provider(id, complete, zeroCostAuthorized = true) {
  return { id, model: id + "-model", zeroCostAuthorized, complete };
}

test("real NIM and OpenAI-compatible adapters fail over without leaving the zero-cost allowlist", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const health = [];
  const nimQuota = { reserve: async () => {} };
  const secondaryQuota = { reserve: async () => {} };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    if (target === "https://nim.test/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "nvidia/test-model" }] }), { status: 200 });
    }
    if (target === "https://nim.test/v1/chat/completions") {
      return new Response(JSON.stringify({ error: { message: "simulated provider outage" } }), { status: 503 });
    }
    if (target === "https://secondary.test/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "verified-model" }] }), { status: 200 });
    }
    if (target === "https://secondary.test/v1/chat/completions") {
      return new Response(JSON.stringify({
        choices: [{ message: { content: "secondary response" } }],
        usage: { prompt_tokens: 12, completion_tokens: 8 }
      }), { status: 200 });
    }
    throw new Error("Unexpected provider URL: " + target);
  };

  try {
    const nim = new NvidiaNimProvider({
      apiKey: "nim-test-key",
      model: "nvidia/test-model",
      baseUrl: "https://nim.test",
      freeTierVerifiedAt: new Date().toISOString(),
      timeoutMs: 1000
    }, nimQuota);
    const secondary = new OpenAICompatibleProvider({
      id: "secondary-free",
      apiKey: "secondary-test-key",
      model: "verified-model",
      baseUrl: "https://secondary.test/v1",
      freeTierVerifiedAt: new Date().toISOString(),
      timeoutMs: 1000
    }, secondaryQuota);
    const router = new ProviderRouter([nim, secondary], {
      onHealth: async (event) => { health.push(event); }
    });

    const result = await router.complete(request);
    assert.equal(result.output, "secondary response");
    assert.equal(result.provider, "secondary-free");
    assert.deepEqual(calls.map((call) => call.url), [
      "https://nim.test/v1/models",
      "https://nim.test/v1/chat/completions",
      "https://secondary.test/v1/models",
      "https://secondary.test/v1/chat/completions"
    ]);
    assert.equal(calls[0].init.headers.authorization, "Bearer nim-test-key");
    assert.equal(calls[1].init.headers.authorization, "Bearer nim-test-key");
    assert.equal(calls[2].init.headers.authorization, "Bearer secondary-test-key");
    assert.equal(calls[3].init.headers.authorization, "Bearer secondary-test-key");
    assert.deepEqual(health.map((event) => [event.provider, event.status]), [
      ["nvidia-nim", "degraded"],
      ["secondary-free", "healthy"]
    ]);
    assert.equal(health[0].failureReason, "provider_request_failed");
    assert.equal(JSON.stringify(health).includes("simulated provider outage"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

