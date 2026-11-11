import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isInnovationCycleDue, evaluateInnovationCandidate, runInnovationCycle } from "../src/innovation-pipeline.mjs";
import { handleWhatsAppVerification, handleWhatsAppWebhook } from "../src/whatsapp-handler.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

function createTestD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrations = readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  for (const migration of migrations) {
    sqlite.exec(readFileSync(resolve(migrationsDir, migration), "utf8"));
  }

  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let values = [];
      const wrapped = {
        bind(...nextValues) {
          values = nextValues;
          return wrapped;
        },
        async run() {
          const result = statement.run(...values);
          return {
            success: true,
            meta: {
              changes: Number(result.changes),
              last_row_id: Number(result.lastInsertRowid || 0),
            },
          };
        },
        async first() {
          return statement.get(...values) ?? null;
        },
        async all() {
          return { results: statement.all(...values) };
        },
        _statement: statement,
        _values: () => values,
      };
      return wrapped;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((item) => {
          const result = item._statement.run(...item._values());
          return {
            success: true,
            meta: {
              changes: Number(result.changes),
              last_row_id: Number(result.lastInsertRowid || 0),
            },
          };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  return { DB, sqlite, close: () => sqlite.close() };
}

test("48-hour innovation cycle: detects due time correctly based on heartbeats", async () => {
  const { DB, close } = createTestD1();
  try {
    const nowMs = Date.now();
    // No heartbeat recorded: due immediately
    assert.equal(await isInnovationCycleDue(DB, nowMs), true);

    // Record heartbeat 10 hours ago: not due
    const tenHoursAgo = new Date(nowMs - 10 * 3600 * 1000).toISOString();
    await DB.prepare("INSERT INTO runtime_heartbeats (id, scheduled_at) VALUES ('innovation-cycle', ?)").bind(tenHoursAgo).run();
    assert.equal(await isInnovationCycleDue(DB, nowMs), false);

    // Record heartbeat 49 hours ago: due
    const fortyNineHoursAgo = new Date(nowMs - 49 * 3600 * 1000).toISOString();
    await DB.prepare("UPDATE runtime_heartbeats SET scheduled_at=? WHERE id='innovation-cycle'").bind(fortyNineHoursAgo).run();
    assert.equal(await isInnovationCycleDue(DB, nowMs), true);
  } finally {
    close();
  }
});

test("48-hour innovation pipeline: generates candidate, enforces zero-cost INR 0, and persists candidate to agent_memory", async () => {
  const { DB, sqlite, close } = createTestD1();
  try {
    const env = {
      DB,
      TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED: "false",
    };
    const nowIso = new Date().toISOString();
    const { candidate, createdTaskId } = await runInnovationCycle(env, nowIso);

    assert.ok(candidate.quality_score >= 90, "Candidate quality score should be >= 90");
    assert.equal(candidate.cost_estimate_inr, 0, "Candidate cost must strictly be INR 0");
    assert.equal(candidate.build_recommended, true);

    // Verify persisted in agent_memory
    const memRow = sqlite.prepare("SELECT memory_key, memory_value FROM agent_memory WHERE owner_id=?").get("8593447241");
    assert.ok(memRow, "Candidate should be stored in agent_memory");
    assert.ok(memRow.memory_key.startsWith("innovation:candidate:"));

    // Verify task created
    assert.ok(createdTaskId, "Task should be created for candidate >= 90");
    const taskRow = sqlite.prepare("SELECT id, status, description FROM tasks WHERE id=?").get(createdTaskId);
    assert.equal(taskRow.status, "awaiting_provider");
    assert.ok(taskRow.description.includes("Score 92/100"));
  } finally {
    close();
  }
});

test("WhatsApp webhook: GET verification succeeds with valid verify_token and fails on invalid", async () => {
  const env = { WHATSAPP_VERIFY_TOKEN: "secure_wa_token_123" };

  const validUrl = new URL("https://edge.test/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=secure_wa_token_123&hub.challenge=test_challenge_code");
  const validRes = handleWhatsAppVerification(validUrl, env);
  assert.equal(validRes.status, 200);
  assert.equal(await validRes.text(), "test_challenge_code");

  const invalidUrl = new URL("https://edge.test/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=test_challenge_code");
  const invalidRes = handleWhatsAppVerification(invalidUrl, env);
  assert.equal(invalidRes.status, 403);
});

test("WhatsApp webhook: POST payload ingests messages into D1 inbound_events table", async () => {
  const { DB, sqlite, close } = createTestD1();
  try {
    const env = { DB };
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        id: "WHATSAPP_ID",
        changes: [{
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "1555000", phone_number_id: "12345" },
            messages: [{
              from: "919999999999",
              id: "wamid.HBgLMTE=",
              timestamp: "1700000000",
              text: { body: "Hello CloudPilot" },
              type: "text"
            }]
          },
          field: "messages"
        }]
      }]
    };

    const req = new Request("https://edge.test/whatsapp/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

    const res = await handleWhatsAppWebhook(req, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.ingested, 1);

    const eventRow = sqlite.prepare("SELECT source, source_event_id, event_type, payload_json FROM inbound_events WHERE source='whatsapp'").get();
    assert.ok(eventRow);
    assert.equal(eventRow.source, "whatsapp");
    assert.equal(eventRow.source_event_id, "wamid.HBgLMTE=");
    assert.equal(eventRow.event_type, "whatsapp.message");
    assert.ok(eventRow.payload_json.includes("Hello CloudPilot"));
  } finally {
    close();
  }
});
