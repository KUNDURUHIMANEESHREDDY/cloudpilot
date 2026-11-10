import test from "node:test";
import assert from "node:assert/strict";
import { makeReply } from "../src/index.mjs";

function fakeDb() {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() { return { results: [] }; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled: 1 };
          if (sql.includes("INSERT INTO inference_quota_daily")) return { requests_reserved: 1 };
          if (sql.includes("UPDATE inference_quota_daily")) return { requests_used: 1 };
          return null;
        }
      };
    }
  };
}

test("ordinary Telegram messages fail closed until zero-cost NVIDIA entitlement is verified", async () => {
  const reply = await makeReply({
    update_id: 101,
    message: { text: "Hello CloudPilot", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
  }, {
    TELEGRAM_OWNER_ID: "12345",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "test-model"
  });

  assert.match(reply, /chat is paused by its service, entitlement, or execution gate/);
  assert.match(reply, /No model request was sent/);
});

test("ordinary owner messages are sent to NVIDIA NIM when every safety gate passes", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  let requestUrl;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Hello from NVIDIA NIM" } }],
      usage: { prompt_tokens: 12, completion_tokens: 5 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const reply = await makeReply({
      update_id: 103,
      message: { text: "What can you do?", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_ZERO_COST_LIMIT_INR: "0",
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "z-ai/glm-5-3-flash",
      DB: fakeDb()
    });

    assert.equal(reply, "Hello from NVIDIA NIM");
    assert.match(requestUrl, /\/v1\/chat\/completions$/);
    assert.match(requestBody.messages.at(-1).content, /What can you do\?/);
    assert.equal(requestBody.model, "z-ai/glm-5-3-flash");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unknown slash commands remain control-plane messages, not model prompts", async () => {
  const reply = await makeReply({
    update_id: 102,
    message: { text: "/not-a-command", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
  }, { TELEGRAM_OWNER_ID: "12345" });

  assert.match(reply, /not connected to the Cloudflare Telegram runtime yet/);
});
