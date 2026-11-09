import test from "node:test";
import assert from "node:assert/strict";
import worker from "../infra/cloudflare/src/index.mjs";

test("health endpoint is available without secrets", async () => {
  const response = await worker.fetch(new Request("https://cloudpilot.test/health"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    service: "cloudpilot-edge",
    status: "ok",
    mode: "edge-ingress",
  });
});

test("Telegram webhook rejects an invalid secret", async () => {
  const response = await worker.fetch(new Request("https://cloudpilot.test/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong" },
    body: JSON.stringify({ update_id: 1 }),
  }), { TELEGRAM_WEBHOOK_SECRET: "correct", EVENTS: { send: async () => assert.fail("must not enqueue") } });
  assert.equal(response.status, 401);
});

test("Telegram webhook queues a validated update without returning its payload", async () => {
  let queued;
  const response = await worker.fetch(new Request("https://cloudpilot.test/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "correct" },
    body: JSON.stringify({ update_id: 42, message: { text: "private message" } }),
  }), {
    TELEGRAM_WEBHOOK_SECRET: "correct",
    EVENTS: { send: async (value) => { queued = value; } },
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(queued.type, "telegram.update");
  assert.equal(queued.updateId, 42);
  assert.equal(queued.payload.message.text, "private message");
});

test("queue consumer persists Telegram events with an idempotent insert", async () => {
  let statement;
  let acknowledged = false;
  const env = {
    DB: {
      prepare(sql) {
        statement = { sql, values: [], bind(...values) { this.values = values; return this; }, async run() {} };
        return statement;
      },
    },
  };
  await worker.queue({ messages: [{
    body: { type: "telegram.update", updateId: 42, receivedAt: "2026-11-09T00:00:00.000Z", payload: { update_id: 42 } },
    ack() { acknowledged = true; },
  }] }, env);
  assert.match(statement.sql, /INSERT OR IGNORE/);
  assert.equal(statement.values[1], "42");
  assert.equal(acknowledged, true);
});
