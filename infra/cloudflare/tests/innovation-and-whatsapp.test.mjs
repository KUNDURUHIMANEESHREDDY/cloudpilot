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
  verifyCandidateEvidence,
  extractRegistrableDomain,
  normalizeUrl,
  isSafePublicUrl,
  claimSimilarity,
  extractClaimKeywords
} from "../src/innovation-pipeline.mjs";
import { handleWhatsAppVerification, handleWhatsAppWebhook } from "../src/whatsapp-handler.mjs";
import worker from "../src/index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

async function metaSignature(rawBody, appSecret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  return "sha256=" + Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

function whatsappPayload(messageId = "wamid.HBgLMTE=") {
  return {
    object: "whatsapp_business_account",
    entry: [{
      id: "WHATSAPP_ID",
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata: { display_phone_number: "1555000", phone_number_id: "12345" },
          messages: [{
            from: "919999999999",
            id: messageId,
            timestamp: "1700000000",
            text: { body: "Hello CloudPilot" },
            type: "text"
          }]
        }
      }]
    }]
  };
}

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

test("domain extractor: correctly extracts multi-label ccTLD registrable domains", () => {
  assert.equal(extractRegistrableDomain("api.service.co.uk"), "service.co.uk");
  assert.equal(extractRegistrableDomain("docs.developer.gov.in"), "developer.gov.in");
  assert.equal(extractRegistrableDomain("www.cloudflare.com"), "cloudflare.com");
  assert.equal(extractRegistrableDomain("sub.deepmind.google"), "deepmind.google");
  assert.equal(extractRegistrableDomain("worker.himaneesh.workers.dev"), "himaneesh.workers.dev");
  assert.equal(extractRegistrableDomain("invalid"), null);
});

test("url normalizer & SSRF protection: strictly rejects loopback, link-local and internal hosts", () => {
  assert.equal(isSafePublicUrl("http://localhost:8080/admin"), false);
  assert.equal(isSafePublicUrl("http://127.0.0.1/secrets"), false);
  assert.equal(isSafePublicUrl("http://169.254.169.254/latest/meta-data"), false);
  assert.equal(isSafePublicUrl("http://10.0.0.1/private"), false);
  assert.equal(isSafePublicUrl("http://192.168.1.1/router"), false);
  assert.equal(isSafePublicUrl("http://172.16.0.5/internal"), false);
  assert.equal(isSafePublicUrl("https://cloudflare.com/docs"), true);
  assert.equal(normalizeUrl("https://example.com:443/docs/#section"), "https://example.com/docs");
  assert.equal(normalizeUrl("http://127.0.0.1:80/path/"), null);
});

test("near-duplicate claim detection: identifies semantic overlap using Jaccard similarity", () => {
  const claim1 = "Cloudflare Workers support zero-cost edge execution with deterministic isolation";
  const claim2 = "Cloudflare Workers offer zero-cost edge execution with deterministic isolation guarantees";
  const claim3 = "Postgres connection pooling reduces database memory overhead";
  
  assert.ok(claimSimilarity(claim1, claim2) >= 0.70, "Near identical claims should have similarity >= 0.70");
  assert.ok(claimSimilarity(claim1, claim3) < 0.20, "Different topics should have low similarity");
});

test("evidence validator: rejects duplicate URLs and near-duplicate claims", async () => {
  const candidate = {
    title: "Duplicate URLs Candidate",
    quality_score: 95,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Criterion 1: Concrete measurable behavior specification",
      "Criterion 2: Zero-cost sandbox execution with no leaks",
      "Criterion 3: Verified cleanup and rollback on failure"
    ],
    metrics: ["Metric 1: 99.9% uptime", "Metric 2: 0 ms delay"],
    evidence: [
      { url: "https://example.com/path#1", publisher: "Example A", claim: "Zero-cost edge execution with deterministic isolation", kind: "official" },
      { url: "https://example.com/path#2", publisher: "Example A", claim: "Zero-cost edge execution with deterministic isolation guarantees", kind: "official" },
      { url: "https://example.com/path/", publisher: "Example A", claim: "Zero-cost edge execution with deterministic isolation", kind: "official" }
    ]
  };

  const audit = await verifyCandidateEvidence(candidate);
  assert.equal(audit.valid, false, "Must fail because deduplication collapses to 1 URL");
  assert.equal(audit.uniqueCount, 1);
  assert.ok(audit.adjustedScore <= 84);
});

test("evidence validator: rejects candidate when evidence claims do not match retrieved content", async () => {
  const candidate = {
    title: "Unmatched Content Claims Project",
    quality_score: 95,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Criterion 1: Concrete measurable behavior specification",
      "Criterion 2: Zero-cost sandbox execution with no leaks",
      "Criterion 3: Verified cleanup and rollback on failure"
    ],
    metrics: ["Metric 1: 99.9% uptime", "Metric 2: 0 ms delay"],
    evidence: [
      { url: "https://cloudflare.com/docs", publisher: "Cloudflare", claim: "Quantum teleportation cryptographic entanglement", kind: "official" },
      { url: "https://developer.nvidia.com/nim", publisher: "NVIDIA", claim: "Submarine geothermal propulsion energy", kind: "research" },
      { url: "https://github.com/blog", publisher: "GitHub", claim: "Interstellar atmospheric plasma generation", kind: "market_data" }
    ]
  };

  // Mock server returning ordinary web content that does not mention these fake claims
  const mockFetch = async () => new Response("Cloudflare edge computing and serverless worker documentation.", { status: 200 });

  const audit = await verifyCandidateEvidence(candidate, mockFetch);
  assert.equal(audit.valid, false);
  assert.equal(audit.claimMatchedSources, 0);
  assert.ok(audit.reasons.some(r => r.includes("substantively support their cited claims in retrieved content")));
});

test("evidence validator: rejects candidate when evidence sources are unreachable or return HTTP errors", async () => {
  const candidate = {
    title: "Unreachable Sources Project",
    quality_score: 95,
    cost_estimate_inr: 0,
    acceptance_criteria: [
      "Criterion 1: Concrete measurable behavior specification",
      "Criterion 2: Zero-cost sandbox execution with no leaks",
      "Criterion 3: Verified cleanup and rollback on failure"
    ],
    metrics: ["Metric 1: 99.9% uptime", "Metric 2: 0 ms delay"],
    evidence: [
      { url: "https://dead-server.example.org/one", publisher: "Pub One", claim: "Unique claim 1 with sufficient length", kind: "official" },
      { url: "https://offline-host.example.com/two", publisher: "Pub Two", claim: "Unique claim 2 with sufficient length", kind: "research" },
      { url: "https://unreachable.example.net/three", publisher: "Pub Three", claim: "Unique claim 3 with sufficient length", kind: "market_data" }
    ]
  };

  const mockFailingFetch = async () => {
    throw new Error("DNS resolution failed");
  };

  const audit = await verifyCandidateEvidence(candidate, mockFailingFetch);
  assert.equal(audit.valid, false);
  assert.equal(audit.reachableSources, 0);
  assert.ok(audit.reasons.some(r => r.includes("must be reachable")));
});

test("evidence validator: accepts fully evidenced, multi-domain, retrieved and claim-verified candidate", async () => {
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
      { url: "https://cloudflare.com/workers", publisher: "Cloudflare", claim: "Workers edge runtime computing platform", kind: "official" },
      { url: "https://developer.nvidia.com/nim", publisher: "NVIDIA", claim: "NVIDIA inference microservices container platform", kind: "research" },
      { url: "https://github.blog/news", publisher: "GitHub", claim: "Automated verification workflows with security gates", kind: "news" }
    ]
  };

  const mockSuccessfulFetch = async (url) => {
    if (url.includes("cloudflare")) return new Response("Cloudflare Workers edge runtime computing platform for distributed apps", { status: 200 });
    if (url.includes("nvidia")) return new Response("NVIDIA inference microservices container platform for high-throughput AI", { status: 200 });
    return new Response("GitHub Actions automated verification workflows with security gates and compliance", { status: 200 });
  };

  const audit = await verifyCandidateEvidence(candidate, mockSuccessfulFetch);
  assert.equal(audit.valid, true);
  assert.equal(audit.adjustedScore, 94);
  assert.equal(audit.independentDomains, 3);
  assert.equal(audit.reachableSources, 3);
  assert.equal(audit.claimMatchedSources, 3);
  assert.equal(audit.reasons.length, 0);
});

test("actual end-to-end innovation pipeline: runInnovationCycle processes candidate through verification and creates approval-gated task", async () => {
  const { DB, sqlite, close } = createTestD1();
  try {
    const mockModelCandidate = {
      title: "Edge Cryptographic Audit Ledger",
      problem_statement: "Need autonomous verification of cron runs.",
      solution: "Persist SHA-256 chain of state digests into local D1.",
      quality_score: 93,
      quality_rationale: "Low-cost local D1 execution, multi-domain research backing.",
      acceptance_criteria: [
        "Criterion 1: Computes state digests in under 10ms",
        "Criterion 2: Persists audit block to D1 with foreign key integrity",
        "Criterion 3: Verified rollback if database write encounters lock"
      ],
      metrics: ["100% digest verification success", "125 INR estimated monthly operational cost"],
      evidence: [
        { url: "https://developers.cloudflare.com/d1", publisher: "Cloudflare", claim: "Cloudflare D1 edge database transactions", kind: "official" },
        { url: "https://csrc.nist.gov/publications/fips-180", publisher: "NIST", claim: "Secure hash standard specification algorithms", kind: "research" },
        { url: "https://github.blog/engineering", publisher: "GitHub", claim: "Cryptographic commit attestation signatures", kind: "news" }
      ],
      cost_estimate_inr: 125,
      build_recommended: true
    };

    const mockFetch = async (url) => {
      if (url.includes("cloudflare")) return new Response("Cloudflare D1 edge database transactions and read replicas", { status: 200 });
      if (url.includes("nist")) return new Response("Secure hash standard specification algorithms including SHA-256", { status: 200 });
      return new Response("Cryptographic commit attestation signatures in Git and GitHub workflows", { status: 200 });
    };

    const env = {
      DB,
      TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED: "true",
      NVIDIA_NIM_PLANNING_ENABLED: "true",
      NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
      NVIDIA_NIM_API_KEY: "nvapi-test-key",
      NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
      // Inject deterministic model output for complete end-to-end pipeline execution
      __mockNimOutput: JSON.stringify(mockModelCandidate)
    };

    const nowIso = new Date().toISOString();
    
    // Execute actual runInnovationCycle with our mock fetch
    const { candidate, createdTaskId } = await runInnovationCycle(env, nowIso, mockFetch);

    // Verify candidate was substantive-evidence checked
    assert.ok(candidate);
    assert.equal(candidate.cost_estimate_inr, 125);

    // Verify task state in database: strictly awaiting_provider (never automatically executing)
    assert.ok(createdTaskId, "Task should be created for verified score >= 90");
    const taskRow = sqlite.prepare("SELECT id, status, description FROM tasks WHERE id=?").get(createdTaskId);
    assert.ok(taskRow);
    assert.equal(taskRow.status, "awaiting_provider");
    assert.ok(taskRow.description.includes("Score 93/100"));

    const eventRow = sqlite.prepare("SELECT event_type, detail FROM task_events WHERE task_id=?").get(createdTaskId);
    assert.equal(eventRow.event_type, "task.innovation_proposed");
    assert.ok(eventRow.detail.includes('"score":93'));
  } finally {
    close();
  }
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

test("WhatsApp webhook: GET verification requires its own dedicated verify token", async () => {
  const env = { WHATSAPP_VERIFY_TOKEN: "secure_wa_token_123", TELEGRAM_WEBHOOK_SECRET: "telegram_secret" };
  const validUrl = new URL("https://edge.test/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=secure_wa_token_123&hub.challenge=test_challenge_code");
  const validRes = handleWhatsAppVerification(validUrl, env);
  assert.equal(validRes.status, 200);
  assert.equal(await validRes.text(), "test_challenge_code");

  const invalidUrl = new URL("https://edge.test/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=test_challenge_code");
  assert.equal(handleWhatsAppVerification(invalidUrl, env).status, 403);
  const telegramFallback = new URL("https://edge.test/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=telegram_secret&hub.challenge=test_challenge_code");
  assert.equal(handleWhatsAppVerification(telegramFallback, { TELEGRAM_WEBHOOK_SECRET: "telegram_secret" }).status, 403);
});

test("WhatsApp webhook: unsigned or modified Meta payloads are rejected", async () => {
  const appSecret = "local-test-meta-app-secret";
  const raw = JSON.stringify(whatsappPayload());
  const env = { WHATSAPP_APP_SECRET: appSecret, WHATSAPP_ALLOWED_USERS: "919999999999", EVENTS: { async send() {} } };
  const unsigned = await handleWhatsAppWebhook(new Request("https://edge.test/whatsapp/webhook", {
    method: "POST", headers: { "content-type": "application/json" }, body: raw
  }), env);
  assert.equal(unsigned.status, 401);

  const wrong = await handleWhatsAppWebhook(new Request("https://edge.test/whatsapp/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    body: raw
  }), env);
  assert.equal(wrong.status, 401);
});

test("WhatsApp webhook: valid signed owner messages are queued as sanitized events", async () => {
  const appSecret = "local-test-meta-app-secret";
  const raw = JSON.stringify(whatsappPayload());
  const queued = [];
  const env = {
    WHATSAPP_APP_SECRET: appSecret,
    WHATSAPP_ALLOWED_USERS: "919999999999",
    EVENTS: { async send(event) { queued.push(event); } }
  };
  const signature = await metaSignature(raw, appSecret);
  const request = new Request("https://edge.test/whatsapp/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body: raw
  });
  const response = await handleWhatsAppWebhook(request, env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, queued: 1 });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].type, "whatsapp.message");
  assert.equal(queued[0].messageId, "wamid.HBgLMTE=");
  assert.deepEqual(queued[0].payload, {
    messageId: "wamid.HBgLMTE=",
    from: "919999999999",
    type: "text",
    text: "Hello CloudPilot",
    timestamp: "1700000000"
  });
});

test("WhatsApp queue executes owner commands without Telegram bot credentials and records the reply once", async () => {
  const { DB, sqlite, close } = createTestD1();
  const originalFetch = globalThis.fetch;
  let sends = 0;
  let acknowledgements = 0;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://graph.facebook.com/v25.0/12345/messages");
      assert.equal(init.method, "POST");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-access-token");
      const body = JSON.parse(init.body);
      assert.equal(body.to, "919999999999");
      assert.equal(body.messaging_product, "whatsapp");
      assert.match(body.text.body, /CloudPilot control/);
      sends += 1;
      return new Response(JSON.stringify({ messages: [{ id: "wamid.outbound" }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    };
    const env = {
      DB, TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_PLANNER_MODE: "d1-native", WHATSAPP_ALLOWED_USERS: "919999999999",
      WHATSAPP_ACCESS_TOKEN: "test-access-token", WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_GRAPH_API_VERSION: "v25.0"
    };
    const event = {
      type: "whatsapp.message", messageId: "wamid.inbound-once", receivedAt: new Date().toISOString(),
      payload: { from: "919999999999", type: "text", text: "/help" }
    };
    const deliver = async () => worker.queue({
      messages: [{ body: event, ack() { acknowledgements += 1; } }]
    }, env);
    await deliver();
    await deliver();
    assert.equal(sends, 1);
    assert.equal(acknowledgements, 2);
    const inbound = sqlite.prepare("SELECT COUNT(*) AS count FROM inbound_events WHERE source='whatsapp' AND source_event_id=?").get(event.messageId);
    assert.equal(inbound.count, 1);
    const outbox = sqlite.prepare("SELECT status,provider_message_id,reply_text FROM whatsapp_reply_outbox WHERE message_id=?").get(event.messageId);
    assert.equal(outbox.status, "sent");
    assert.equal(outbox.provider_message_id, "wamid.outbound");
    assert.match(outbox.reply_text, /CloudPilot control/);
  } finally {
    globalThis.fetch = originalFetch;
    close();
  }
});

test("WhatsApp redelivery does not repeat owner command side effects", async () => {
  const { DB, sqlite, close } = createTestD1();
  const originalFetch = globalThis.fetch;
  let sends = 0;
  let memorySyncEvents = 0;
  let acknowledgements = 0;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://graph.facebook.com/v25.0/12345/messages");
      const body = JSON.parse(init.body);
      assert.match(body.text.body, /Saved durable memory/);
      sends += 1;
      return new Response(JSON.stringify({ messages: [{ id: "wamid.memory-reply" }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    };
    const env = {
      DB, TELEGRAM_OWNER_ID: "8593447241",
      WHATSAPP_ALLOWED_USERS: "919999999999",
      WHATSAPP_ACCESS_TOKEN: "test-access-token", WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_GRAPH_API_VERSION: "v25.0",
      EVENTS: {
        async send(event) {
          if (event.type === "memory.sync") memorySyncEvents += 1;
        }
      }
    };
    const event = {
      type: "whatsapp.message", messageId: "wamid.memory-command", receivedAt: new Date().toISOString(),
      payload: { from: "919999999999", type: "text", text: "/remember incident_mode do not repeat side effects" }
    };
    const deliver = async () => worker.queue({
      messages: [{ body: event, ack() { acknowledgements += 1; } }]
    }, env);

    await deliver();
    await deliver();

    assert.equal(memorySyncEvents, 1, "duplicate deliveries must not enqueue the same command side effect twice");
    assert.equal(sends, 1, "duplicate deliveries must not send a second reply");
    assert.equal(acknowledgements, 2);
    const memory = sqlite.prepare("SELECT memory_value FROM agent_memory WHERE owner_id=? AND memory_key=?").get("8593447241", "incident_mode");
    assert.equal(memory.memory_value, "do not repeat side effects");
    const syncRows = sqlite.prepare("SELECT COUNT(*) AS count FROM memory_sync_outbox WHERE owner_id=? AND memory_key=?").get("8593447241", "incident_mode");
    assert.equal(syncRows.count, 1);
    const outbox = sqlite.prepare("SELECT status FROM whatsapp_reply_outbox WHERE message_id=?").get(event.messageId);
    assert.equal(outbox.status, "sent");
  } finally {
    globalThis.fetch = originalFetch;
    close();
  }
});

test("WhatsApp cannot approve Telegram-bound dashboard login challenges", async () => {
  const { DB, sqlite, close } = createTestD1();
  const originalFetch = globalThis.fetch;
  let replyText = "";
  try {
    globalThis.fetch = async (_url, init) => {
      replyText = JSON.parse(init.body).text.body;
      return new Response(JSON.stringify({ messages: [{ id: "wamid.login-reply" }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    };
    const env = {
      DB, TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_PLANNER_MODE: "d1-native", WHATSAPP_ALLOWED_USERS: "919999999999",
      WHATSAPP_ACCESS_TOKEN: "test-access-token", WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_GRAPH_API_VERSION: "v25.0"
    };
    const event = {
      type: "whatsapp.message", messageId: "wamid.dashboard-login", receivedAt: new Date().toISOString(),
      payload: { from: "919999999999", type: "text", text: "/dashboard_login one-time-code" }
    };
    await worker.queue({
      messages: [{ body: event, ack() {} }]
    }, env);
    assert.match(replyText, /must be approved from the configured Telegram private chat/);
    const session = sqlite.prepare("SELECT COUNT(*) AS count FROM control_plane_sessions").get();
    assert.equal(session.count, 0);
  } finally {
    globalThis.fetch = originalFetch;
    close();
  }
});

test("WhatsApp ambiguous or unconfigured reply delivery is never automatically replayed", async () => {
  const { DB, sqlite, close } = createTestD1();
  const originalFetch = globalThis.fetch;
  let sends = 0;
  let acknowledgements = 0;
  try {
    globalThis.fetch = async () => {
      sends += 1;
      throw new Error("connection closed after request");
    };
    const env = {
      DB, TELEGRAM_OWNER_ID: "8593447241",
      CLOUDPILOT_PLANNER_MODE: "d1-native", WHATSAPP_ALLOWED_USERS: "919999999999",
      WHATSAPP_ACCESS_TOKEN: "test-access-token", WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_GRAPH_API_VERSION: "v25.0"
    };
    const event = {
      type: "whatsapp.message", messageId: "wamid.ambiguous", receivedAt: new Date().toISOString(),
      payload: { from: "919999999999", type: "text", text: "/help" }
    };
    const deliver = async () => worker.queue({
      messages: [{ body: event, ack() { acknowledgements += 1; } }]
    }, env);
    await deliver();
    await deliver();
    assert.equal(sends, 1);
    assert.equal(acknowledgements, 2);
    const outbox = sqlite.prepare("SELECT status,last_error FROM whatsapp_reply_outbox WHERE message_id=?").get(event.messageId);
    assert.equal(outbox.status, "needs_review");
    assert.equal(outbox.last_error, "whatsapp_delivery_outcome_unknown");
  } finally {
    globalThis.fetch = originalFetch;
    close();
  }
});
