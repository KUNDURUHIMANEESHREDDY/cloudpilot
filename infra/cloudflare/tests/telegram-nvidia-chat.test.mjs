import test from "node:test";
import assert from "node:assert/strict";
import { makeReply } from "../src/index.mjs";

function streamedNimResponse(content, promptTokens = 12, completionTokens = 5) {
  const model = "stepfun-ai/step-5-preview";
  const chunks = [
    { model, choices: [{ delta: { role: "assistant", content } }] },
    { model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } }
  ];
  const body = chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function fakeDb() {
  const quota = { requests_reserved: 0, requests_used: 0, tokens_reserved: 0, tokens_used: 0, cost_microunits: 0 };
  const usage = { requests: 0, tokens: 0 };
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async all() { return { results: [] }; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled: 1 };
          if (sql.includes("FROM inference_usage_events")) return { ...usage };
          if (sql.includes("INSERT INTO inference_usage_events")) {
            usage.requests += 1;
            usage.tokens += Number(values[4] || 0);
            return { event_id: values[0] };
          }
          if (sql.includes("FROM nvidia_provider_registry")) return {
            provider: "nvidia-nim", endpoint: "https://integrate.api.nvidia.com",
            model_id: "stepfun-ai/step-5-preview", credential_binding: "NVIDIA_NIM_API_KEY",
            allowed_environment: "development", enabled: 1, production_eligible: 0,
            entitlement_status: "developer_preview_verified", max_requests_per_day: 10,
            max_tokens_per_day: 20000
          };
          if (sql.includes("SELECT requests_reserved,requests_used,tokens_reserved,tokens_used")) return { ...quota };
          if (sql.includes("INSERT INTO inference_quota_daily")) {
            quota.requests_reserved += 1;
            quota.tokens_reserved += Number(values[2] || 0);
            return { requests_reserved: quota.requests_reserved };
          }
          if (sql.includes("UPDATE inference_quota_daily")) {
            quota.requests_reserved -= 1;
            quota.requests_used += 1;
            quota.tokens_reserved -= Number(values[0] || 0);
            quota.tokens_used += Number(values[1] || 0);
            return { requests_used: quota.requests_used, tokens_used: quota.tokens_used };
          }
          return null;
        }
      };
    }
  };
}

test("ordinary Telegram messages fail closed until NVIDIA access and required runtime gates are verified", async () => {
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
    return streamedNimResponse("Hello from NVIDIA NIM", 12, 5);
  };
  try {
    const reply = await makeReply({
      update_id: 103,
      message: { text: "What can you do?", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      DB: fakeDb()
    });

    assert.equal(reply, "Hello from NVIDIA NIM");
    assert.match(requestUrl, /\/v1\/chat\/completions$/);
    assert.match(requestBody.messages.at(-1).content, /What can you do\?/);
    assert.equal(requestBody.model, "stepfun-ai/step-5-preview");
    assert.equal(requestBody.max_tokens, 256);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unique NVIDIA live-check confirms model, latency, and uncapped D1 usage accounting", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return streamedNimResponse("NIM_OK", 9, 2);
  };
  try {
    const reply = await makeReply({
      update_id: 104,
      message: { text: "CLOUDPILOT_NIM_LIVE_CHECK_20261110_TEST1234", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      NVIDIA_NIM_FALLBACK_MODELS: "",
      DB: fakeDb()
    });
    assert.match(reply, /Result: NIM_OK/);
    assert.match(reply, /Returned model: stepfun-ai\/step-5-preview/);
    assert.match(reply, /Latency: \d+ ms/);
    assert.match(reply, /D1 usage record: CONFIRMED/);
    assert.match(reply, /Requests\/tokens recorded today: 1\/11/);
    assert.equal(requestBody.max_tokens, 128);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("owner-only NVIDIA command toggles runtime control without sending inference", async () => {
  let enabled = 0;
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled };
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO nvidia_runtime_control")) enabled = Number(values[1]);
          return { meta: { changes: 1 } };
        }
      };
      return statement;
    }
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("control commands must not call NVIDIA"); };
  const env = {
    TELEGRAM_OWNER_ID: "12345",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
    DB: db
  };
  try {
    const onReply = await makeReply({
      update_id: 201,
      message: { text: "/nvidia on", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, env);
    assert.match(onReply, /service is ON/);
    assert.equal(enabled, 1);

    const offReply = await makeReply({
      update_id: 202,
      message: { text: "/nvidia off", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, env);
    assert.match(offReply, /service is OFF/);
    assert.equal(enabled, 0);

    const unauthorized = await makeReply({
      update_id: 203,
      message: { text: "/nvidia on", from: { id: 99999 }, chat: { id: 99999, type: "private" } }
    }, env);
    assert.equal(unauthorized, null);
    assert.equal(enabled, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("owner-only /models command is the primary service switch and defaults to status", async () => {
  let enabled = 0, writes = 0, fetchCalls = 0;
  const DB = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled };
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO nvidia_runtime_control")) {
            enabled = Number(values[1]);
            writes++;
          }
          return { meta: { changes: 1 } };
        }
      };
      return statement;
    }
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("model control commands must not invoke inference"); };
  const env = {
    TELEGRAM_OWNER_ID: "12345",
    CLOUDPILOT_ENV: "development",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
    DB
  };
  const send = (text, fromId = 12345) => makeReply({
    update_id: 210 + writes,
    message: { text, from: { id: fromId }, chat: { id: fromId, type: "private" } }
  }, env);
  try {
    const defaultStatus = await send("/models");
    assert.match(defaultStatus, /NVIDIA NIM status/);
    assert.match(defaultStatus, /Service: OFF/);
    assert.equal(writes, 0);

    const onReply = await send("/models on");
    assert.match(onReply, /service is ON/);
    assert.equal(enabled, 1);

    const status = await send("/models status");
    assert.match(status, /Service: ON/);

    const offReply = await send("/models off");
    assert.match(offReply, /service is OFF/);
    assert.equal(enabled, 0);
    assert.equal(writes, 2);

    const unauthorized = await send("/models on", 99999);
    assert.equal(unauthorized, null);
    assert.equal(enabled, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("production /models on cannot override the production entitlement gate", async () => {
  let enabled = 0, writes = 0, fetchCalls = 0;
  const DB = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled };
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO nvidia_runtime_control")) {
            enabled = Number(values[1]);
            writes++;
          }
          return { meta: { changes: 1 } };
        }
      };
      return statement;
    }
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("production model enable must not invoke inference"); };
  try {
    const reply = await makeReply({
      update_id: 220,
      message: { text: "/models on", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      CLOUDPILOT_ENV: "production",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_PLANNING_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      DB
    });
    assert.match(reply, /remains OFF/);
    assert.match(reply, /not production/);
    assert.equal(enabled, 0);
    assert.equal(writes, 0);
    assert.equal(fetchCalls, 0);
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

test("saved owner memory is injected into chat prompt context", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return streamedNimResponse("I recall your project memory", 15, 6);
  };
  const db = fakeDb();
  const originalPrepare = db.prepare;
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    if (sql.includes("SELECT memory_key,memory_value FROM agent_memory")) {
      return {
        bind() {
          return {
            async all() {
              return { results: [{ memory_key: "project", memory_value: "CloudPilot autonomous assistant" }] };
            }
          };
        }
      };
    }
    return stmt;
  };
  try {
    const reply = await makeReply({
      update_id: 301,
      message: { text: "What is my project?", from: { id: 12345 }, chat: { id: 12345, type: "private" } }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      DB: db
    });
    assert.equal(reply, "I recall your project memory");
    const prompt = requestBody.messages.at(-1).content;
    assert.match(prompt, /\[Saved owner memory\]/);
    assert.match(prompt, /project: CloudPilot autonomous assistant/);
    assert.match(prompt, /What is my project\?/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test("Telegram GitHub report requests fetch public repository evidence before NIM summarization", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  let inferenceBody;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    requested.push(target);
    if (target.startsWith("https://api.github.com/")) {
      if (target.endsWith("/repos/acme/widget")) return new Response(JSON.stringify({
        private: false, default_branch: "main", description: "Example repository", language: "TypeScript",
        stargazers_count: 3, forks_count: 1, open_issues_count: 0
      }), { status: 200 });
      if (target.includes("/contents?ref=main")) return new Response(JSON.stringify([
        { name: "README.md", type: "file" }, { name: "src", type: "dir" }
      ]), { status: 200 });
      if (target.includes("/contents/README.md?ref=main")) return new Response(JSON.stringify({
        type: "file", encoding: "base64", size: 22,
        content: btoa(unescape(encodeURIComponent("# Example repository\\nPurpose and architecture")))
      }), { status: 200 });
      if (target.includes("/commits?per_page=5")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response("not found", { status: 404 });
    }
    if (target.startsWith("https://integrate.api.nvidia.com/")) {
      inferenceBody = JSON.parse(options.body);
      return streamedNimResponse("Repository report generated", 40, 20);
    }
    throw new Error("Unexpected outbound host: " + target);
  };
  try {
    const reply = await makeReply({
      update_id: 501,
      message: {
        text: "https://github.com/acme/widget get the report of this repo",
        from: { id: 12345 },
        chat: { id: 12345, type: "private" }
      }
    }, {
      TELEGRAM_OWNER_ID: "12345",
      NVIDIA_NIM_EXECUTION_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      DB: fakeDb()
    });
    assert.equal(reply, "Repository report generated");
    assert.ok(requested.some(url => url === "https://api.github.com/repos/acme/widget"));
    assert.ok(requested.some(url => url.includes("/contents/README.md?ref=main")));
    assert.match(inferenceBody.messages.at(-1).content, /Example repository/);
    assert.match(inferenceBody.messages.at(-1).content, /Purpose and architecture/);
    assert.ok(requested.every(url => url.startsWith("https://api.github.com/") || url.startsWith("https://integrate.api.nvidia.com/")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
