import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isInnovationCycleDue,
  evaluateInnovationCandidate,
  runInnovationCycle,
  validateCandidateEvidence
} from "../src/innovation-pipeline.mjs";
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

test("evidence validator: rejects fabricated high scores lacking required independent domains", () => {
  const candidate = {
    title: "Fabricated High Score Project",
    quality_score: 98,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Persists records durably to SQLite with zero error rate",
      "Executes queries in under 5ms CPU budget without heap spikes",
      "Logs cryptographically signed audit trail to durable store"
    ],
    metrics: [
      "100% test pass rate across 50 simulated execution cycles",
      "0 INR spend across all cloud resources"
    ],
    evidence: [
      { url: "https://example.com/one", publisher: "Blog A", claim: "Claim 1", kind: "official" },
      { url: "https://example.com/two", publisher: "Blog A", claim: "Claim 2", kind: "news" },
      { url: "https://example.com/three", publisher: "Blog A", claim: "Claim 3", kind: "community" }
    ]
  };

  const audit = validateCandidateEvidence(candidate);
  assert.equal(audit.valid, false, "Must reject when evidence comes from only one domain");
  assert.ok(audit.adjustedScore < 90, "Adjusted score must be capped below 90");
  assert.ok(audit.reasons.some(r => r.includes("2 distinct, independent publisher domains")));
});

test("evidence validator: rejects missing or insufficient evidence citations", () => {
  const candidate = {
    title: "Missing Evidence Project",
    quality_score: 95,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Criterion 1: Concrete measurable behavior specification",
      "Criterion 2: Zero-cost sandbox execution with no leaks",
      "Criterion 3: Verified cleanup and rollback on failure"
    ],
    metrics: ["Metric 1: 99.9% uptime", "Metric 2: 0 ms delay"],
    evidence: []
  };

  const audit = validateCandidateEvidence(candidate);
  assert.equal(audit.valid, false);
  assert.ok(audit.adjustedScore <= 84);
  assert.ok(audit.reasons.some(r => r.includes("at least 3 verifiable evidence references")));
});

test("evidence validator: rejects malformed or insufficient acceptance criteria and metrics", () => {
  const candidate = {
    title: "Malformed Criteria Project",
    quality_score: 95,
    cost_estimate_inr: 0,
    acceptance_criteria: ["short", ""], // less than 3 valid items
    metrics: ["only-one-metric"], // less than 2
    evidence: [
      { url: "https://cloudflare.com/docs", publisher: "Cloudflare", claim: "Claim 1", kind: "official" },
      { url: "https://nvidia.com/nim", publisher: "NVIDIA", claim: "Claim 2", kind: "research" },
      { url: "https://github.com/features", publisher: "GitHub", claim: "Claim 3", kind: "market_data" }
    ]
  };

  const audit = validateCandidateEvidence(candidate);
  assert.equal(audit.valid, false);
  assert.ok(audit.adjustedScore <= 84);
  assert.ok(audit.reasons.some(r => r.includes("acceptance criteria")));
  assert.ok(audit.reasons.some(r => r.includes("success metrics")));
});

test("evidence validator: accepts fully evidenced candidate and retains >= 90 score", () => {
  const candidate = {
    title: "Legitimate Verified Project",
    quality_score: 94,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Criterion 1: Zero-cost edge execution in under 20ms",
      "Criterion 2: Persistent D1 state updates with strict FK integrity",
      "Criterion 3: Verified fail-closed recovery on network timeout"
    ],
    metrics: [
      "Metric 1: 100% deterministic reproducibility across tests",
      "Metric 2: INR 0.00 incurred per 10,000 requests"
    ],
    evidence: [
      { url: "https://cloudflare.com/workers", publisher: "Cloudflare", claim: "Zero-cost edge workers", kind: "official" },
      { url: "https://developer.nvidia.com/nim", publisher: "NVIDIA", claim: "Free NIM developer tier", kind: "research" },
      { url: "https://github.com/blog", publisher: "GitHub", claim: "Automated verification workflows", kind: "news" }
    ]
  };

  const audit = validateCandidateEvidence(candidate);
  assert.equal(audit.valid, true);
  assert.equal(audit.adjustedScore, 94);
  assert.equal(audit.reasons.length, 0);
});

test("48-hour innovation cycle: detects due time correctly based on heartbeats", async () => {
  const { DB, close } = createTestD1();
  try {
    const nowMs = Date.now();
    assert.equal(await isInnovationCycleDue(DB, nowMs), true);

    const tenHoursAgo = new Date(nowMs - 10 * 3600 * 1000).toISOString();
    await DB.prepare("INSERT INTO runtime_heartbeats (id, scheduled_at) VALUES ('innovation-cycle', ?)").bind(tenHoursAgo).run();
    assert.equal(await isInnovationCycleDue(DB, nowMs), false);

    const fortyNineHoursAgo = new Date(nowMs - 49 * 3600 * 1000).toISOString();
    await DB.prepare("UPDATE runtime_heartbeats SET scheduled_at=? WHERE id='innovation-cycle'").bind(fortyNineHoursAgo).run();
    assert.equal(await isInnovationCycleDue(DB, nowMs), true);
  } finally {
    close();
  }
});

test("48-hour innovation pipeline: verifies task creation is approval-gated in awaiting_provider", async () => {
  const { DB, sqlite, close } = createTestD1();
  try {
    const env = {
      DB,
      TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED: "false",
    };
    const nowIso = new Date().toISOString();
    const { candidate, createdTaskId } = await runInnovationCycle(env, nowIso);

    // Fallback proposal must be capped below 90 and build_recommended must be false
    assert.ok(candidate.quality_score < 90, "Fallback candidate score must be < 90");
    assert.equal(candidate.cost_estimate_inr, 0, "Candidate cost must strictly be INR 0");
    assert.equal(candidate.build_recommended, false);
    assert.equal(candidate.generated_by, "deterministic-fallback");
    assert.equal(createdTaskId, null, "Fallback candidate must NEVER create an automated task");

    // Persisted candidate record in memory
    const memRow = sqlite.prepare("SELECT memory_key, memory_value FROM agent_memory WHERE owner_id=?").get("8593447241");
    assert.ok(memRow, "Candidate should be stored in agent_memory");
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
