import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleControlPlaneRequest, renderControlPlaneDashboard } from "../src/control-plane.mjs";
import worker, { makeReply } from "../src/index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");
const OWNER = "123456";
const SESSION = "a".repeat(64);

function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  const migrations = readdirSync(migrationsDir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  for (const migration of migrations) sqlite.exec(readFileSync(resolve(migrationsDir, migration), "utf8"));
  const now = new Date().toISOString();
  sqlite.prepare("INSERT INTO control_plane_sessions (token_hash,owner_id,created_at,expires_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(createHash("sha256").update(SESSION).digest("hex"), OWNER, now, "2099-01-01T00:00:00.000Z", now);
  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let values = [];
      const wrapped = {
        bind(...args) { values = args; return wrapped; },
        async run() {
          const result = statement.run(...values);
          return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid || 0) } };
        },
        async first() { return statement.get(...values) ?? null; },
        async all() { return { results: statement.all(...values) }; },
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
          return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid || 0) } };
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
function makeEnv(DB) {
  return {
    DB,
    EVENTS: { send: async () => {} },
    TELEGRAM_OWNER_ID: OWNER,
    TELEGRAM_BOT_TOKEN: "test-telegram-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    CLOUDPILOT_D1_DATABASE_ID: "test-d1-id",
    CLOUDPILOT_EDGE_URL: "https://cloudpilot-edge.himaneeshreddyk.workers.dev",
    CLOUDPILOT_PLANNER_MODE: "d1-native",
  };
}
function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("cookie", "__Host-cloudpilot_session=" + SESSION);
  const method = String(options.method || "GET").toUpperCase();
  if (["POST", "PUT", "DELETE"].includes(method) && !headers.has("origin")) headers.set("origin", "https://edge.test");
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return new Request("https://edge.test" + path, { ...options, headers });
}
async function seedTask(sqlite, taskId, approvalId, owner = OWNER) {
  const now = "2026-11-14T00:00:00.000Z";
  sqlite.prepare("INSERT INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at) VALUES (?,'telegram',?,?,?,'waiting_approval',?,?)")
    .run(taskId, "event-" + taskId, owner, "Review " + taskId, now, now);
  sqlite.prepare("INSERT INTO task_runs (id,task_id,state,attempt_count,max_attempts,created_at,updated_at) VALUES (?,?, 'waiting_approval',0,3,?,?)")
    .run("run-" + taskId, taskId, now, now);
  sqlite.prepare("INSERT INTO execution_plans (id,task_id,plan_version,provider,model,status,plan_json,created_at,updated_at) VALUES (?,?,2,'disabled','none','draft','{}',?,?)")
    .run("plan-" + taskId, taskId, now, now);
  sqlite.prepare("INSERT INTO orchestrator_jobs (id,task_id,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,'blocked',0,5,?,?,?)")
    .run("job-" + taskId, taskId, now, now, now);
  sqlite.prepare("INSERT INTO task_approvals (id,task_id,owner_id,status,created_at,expires_at) VALUES (?,?,?,'pending',?,?)")
    .run(approvalId, taskId, owner, now, "2099-01-01T00:00:00.000Z");
}

test("D1 control plane requires a Telegram-issued browser session, not bootstrap bearer secrets", async () => {
  const { DB, close } = createD1();
  try {
    const unauthorized = await handleControlPlaneRequest(new Request("https://edge.test/v1/auth/session"), makeEnv(DB));
    assert.equal(unauthorized.status, 401);
    const authenticated = await handleControlPlaneRequest(
      new Request("https://edge.test/v1/auth/session", { headers: { cookie: "__Host-cloudpilot_session=" + SESSION } }),
      makeEnv(DB),
    );
    assert.equal(authenticated.status, 200);
    assert.equal((await authenticated.json()).authenticated, true);
  } finally { close(); }
});

test("Telegram owner approves a one-time dashboard login and receives an HttpOnly session", async () => {
  const { DB, sqlite, close } = createD1();
  try {
    const env = makeEnv(DB);
    const start = await handleControlPlaneRequest(request("/v1/auth/telegram/start", { method: "POST", body: "{}" }), env);
    assert.equal(start.status, 201);
    const challenge = await start.json();
    assert.match(challenge.code, /^[A-F0-9]{32}$/);
    assert.match(challenge.command, /^\/dashboard_login [A-F0-9]{32}$/);
    const stored = sqlite.prepare("SELECT code_hash,status,expires_at FROM control_plane_login_challenges WHERE id=?").get(challenge.challenge_id);
    assert.equal(stored.status, "pending");
    assert.notEqual(stored.code_hash, challenge.code);

    const otherOwner = await makeReply({ update_id: 700, message: { text: challenge.command, from: { id: "999999" }, chat: { id: "999999", type: "private" } } }, env);
    assert.equal(otherOwner, null);
    const approvalMessage = await makeReply({ update_id: 701, message: { text: challenge.command, from: { id: OWNER }, chat: { id: OWNER, type: "private" } } }, env);
    assert.match(approvalMessage, /Dashboard login approved/);
    assert.equal(sqlite.prepare("SELECT status FROM control_plane_login_challenges WHERE id=?").get(challenge.challenge_id).status, "approved");

    const poll = await handleControlPlaneRequest(request("/v1/auth/telegram/poll", { method: "POST", body: JSON.stringify({ challenge_id: challenge.challenge_id, code: challenge.code }) }), env);
    assert.equal(poll.status, 200);
    assert.equal((await poll.json()).status, "authenticated");
    const setCookie = poll.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(";")[0];
    const session = await handleControlPlaneRequest(new Request("https://edge.test/v1/auth/session", { headers: { cookie } }), env);
    assert.equal(session.status, 200);
    const replay = await handleControlPlaneRequest(request("/v1/auth/telegram/poll", { method: "POST", body: JSON.stringify({ challenge_id: challenge.challenge_id, code: challenge.code }) }), env);
    assert.equal(replay.status, 409);
  } finally { close(); }
});

test("cookie-authenticated state changes reject cross-origin requests", async () => {
  const { DB, close } = createD1();
  try {
    const response = await handleControlPlaneRequest(new Request("https://edge.test/v1/memory", {
      method: "POST",
      headers: { cookie: "__Host-cloudpilot_session=" + SESSION, origin: "https://attacker.test", "content-type": "application/json" },
      body: JSON.stringify({ key: "x", value: "y" }),
    }), makeEnv(DB));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "same_origin_request_required");
  } finally { close(); }
});

test("overview returns owner-scoped dashboard activity and seven-day task volume without writing", async () => {
  const { DB, sqlite, close } = createD1();
  const previousFetch = globalThis.fetch;
  try {
    await seedTask(sqlite, "task-owner", "approval-owner", OWNER);
    await seedTask(sqlite, "task-other-owner", "approval-other", "999999");
    const activityAt = new Date().toISOString();
    sqlite.prepare("UPDATE tasks SET created_at=?,updated_at=? WHERE id=?").run(activityAt, activityAt, "task-owner");
    sqlite.prepare("INSERT INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)")
      .run("task-owner", "task.created", "Owner task was recorded", activityAt);
    sqlite.prepare("INSERT INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)")
      .run("task-other-owner", "task.created", "Other owner's private event", activityAt);
    const env = makeEnv(DB);
    Object.assign(env, {
      CLOUDPILOT_ENV: "production",
      CLOUDPILOT_MODEL_PROVIDER: "anthropic",
      CLOUDPILOT_MODEL_ID: "claude-sonnet-5-5",
      ANTHROPIC_MODEL_ID: "claude-sonnet-5-5",
      CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED: "true",
      CLOUDPILOT_MODEL_PLANNING_ENABLED: "true",
      CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
      CLOUDPILOT_MODEL_EXECUTION_ENABLED: "true",
    });
    globalThis.fetch = async () => {
      throw new Error("dashboard readiness must not call the Worker over HTTP");
    };
    const before = sqlite.prepare("SELECT (SELECT COUNT(*) FROM tasks) AS tasks,(SELECT COUNT(*) FROM task_events) AS events").get();
    const overviewResponse = await handleControlPlaneRequest(request("/v1/overview"), env);
    assert.equal(overviewResponse.status, 200);
    const overview = await overviewResponse.json();
    assert.equal(overview.database.provider, "cloudflare-d1");
    assert.equal(overview.counts.tasks, 1);
    assert.equal(overview.counts.tasks_last_7d, 1);
    assert.equal(overview.counts.tasks_previous_7d, 0);
    assert.equal(overview.readiness.planner, "d1-native");
    assert.equal(overview.readiness.inference.provider, "anthropic");
    assert.equal(overview.readiness.autonomy.execution_enabled, true);
    assert.equal(overview.recent_tasks.length, 1);
    assert.equal(overview.recent_tasks[0].id, "task-owner");
    assert.equal(overview.recent_activity.length, 1);
    assert.equal(overview.recent_activity[0].task_id, "task-owner");
    assert.equal(overview.recent_activity[0].detail, "Owner task was recorded");
    assert.equal(overview.activity_by_day.length, 7);
    assert.equal(overview.activity_by_day.reduce((total, day) => total + day.count, 0), 1);
    const tasksResponse = await handleControlPlaneRequest(request("/v1/tasks"), env);
    const tasks = await tasksResponse.json();
    assert.equal(tasks.tasks.length, 1);
    assert.equal(tasks.tasks[0].id, "task-owner");
    const after = sqlite.prepare("SELECT (SELECT COUNT(*) FROM tasks) AS tasks,(SELECT COUNT(*) FROM task_events) AS events").get();
    assert.deepEqual(after, before);
  } finally {
    globalThis.fetch = previousFetch;
    close();
  }
});
test("task approval writes only to the existing D1 ledger, audits the decision and queues gated dispatch", async () => {
  const { DB, sqlite, close } = createD1();
  try {
    await seedTask(sqlite, "task-approve", "approval-approve");
    const queued = [];
    const env = makeEnv(DB);
    env.EVENTS.send = async (event) => queued.push(event);
    assert.equal(sqlite.prepare("SELECT status FROM task_approvals WHERE id='approval-approve'").get().status, "pending");
    const response = await handleControlPlaneRequest(
      request("/v1/approvals/approval-approve/decision", { method: "POST", body: JSON.stringify({ decision: "approved", reason: "review passed" }) }),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).dispatch_queued, true);
    assert.equal(sqlite.prepare("SELECT status FROM task_approvals WHERE id='approval-approve'").get().status, "approved");
    assert.equal(sqlite.prepare("SELECT status FROM tasks WHERE id='task-approve'").get().status, "awaiting_provider");
    assert.equal(sqlite.prepare("SELECT status FROM execution_plans WHERE task_id='task-approve'").get().status, "approved");
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_jobs WHERE task_id='task-approve'").get().status, "blocked");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM task_events WHERE task_id='task-approve' AND event_type='task.approval_approved'").get().total, 1);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].type, "orchestrator.dispatch");
    const replay = await handleControlPlaneRequest(
      request("/v1/approvals/approval-approve/decision", { method: "POST", body: JSON.stringify({ decision: "approved", reason: "second attempt" }) }),
      env,
    );
    assert.equal(replay.status, 409);
    assert.equal(queued.length, 1);
  } finally { close(); }
});

test("step approval requires exact action hash prefix and remains owner-scoped", async () => {
  const { DB, sqlite, close } = createD1();
  try {
    const now = "2026-11-14T00:00:00.000Z";
    const taskId = "task-step";
    const approvalId = "approval-step";
    const hash = "a".repeat(64);
    await seedTask(sqlite, taskId, "approval-task-unused");
    sqlite.prepare("INSERT INTO orchestrator_step_runs (id,task_id,step_id,sequence_no,agent,tool,status,attempt_count,input_json,created_at,updated_at) VALUES (?,?,?,1,'builder','repository_write','needs_review',0,'{}',?,?)")
      .run("step-row", taskId, "step-1", now, now);
    sqlite.prepare("INSERT INTO orchestrator_step_approvals (id,task_id,step_id,owner_id,status,action_hash,action_json,created_at,expires_at) VALUES (?,?,?,?,'pending',?,'{}',?,?)")
      .run(approvalId, taskId, "step-1", OWNER, hash, now, "2099-01-01T00:00:00.000Z");
    const wrong = await handleControlPlaneRequest(
      request("/v1/step-approvals/" + approvalId + "/decision", { method: "POST", body: JSON.stringify({ decision: "approved", reason: "approved", actionHashPrefix: "b".repeat(16) }) }),
      makeEnv(DB),
    );
    assert.equal(wrong.status, 409);
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_step_approvals WHERE id=?").get(approvalId).status, "pending");
    const response = await handleControlPlaneRequest(
      request("/v1/step-approvals/" + approvalId + "/decision", { method: "POST", body: JSON.stringify({ decision: "approved", reason: "approved", actionHashPrefix: hash.slice(0,16) }) }),
      makeEnv(DB),
    );
    assert.equal(response.status, 200);
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_step_approvals WHERE id=?").get(approvalId).status, "approved");
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_step_runs WHERE task_id=?").get(taskId).status, "retry");
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_jobs WHERE task_id=?").get(taskId).status, "blocked");
  } finally { close(); }
});

test("owner memory can be managed in D1 but credential-shaped values are rejected", async () => {
  const { DB, sqlite, close } = createD1();
  try {
    const save = await handleControlPlaneRequest(
      request("/v1/memory", { method: "POST", body: JSON.stringify({ key: "architecture.database", value: "Cloudflare D1 is the canonical persistent database." }) }),
      makeEnv(DB),
    );
    assert.equal(save.status, 201);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM agent_memory WHERE owner_id=?").get(OWNER).total, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM memory_sync_outbox WHERE owner_id=? AND status='pending'").get(OWNER).total, 1);
    const memoryId = sqlite.prepare("SELECT id FROM agent_memory WHERE owner_id=? AND memory_key='architecture.database'").get(OWNER).id;
    const pendingDelete = await handleControlPlaneRequest(request("/v1/memory/" + memoryId, { method: "DELETE" }), makeEnv(DB));
    assert.equal(pendingDelete.status, 409, "memory delete must not race a pending Mem0 sync");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM agent_memory WHERE id=?").get(memoryId).total, 1);
    const secret = await handleControlPlaneRequest(
      request("/v1/memory", { method: "POST", body: JSON.stringify({ key: "bad.secret", value: "sk-abcdefghijklmnopqrstuvwxyzaBCDEFG" }) }),
      makeEnv(DB),
    );
    assert.equal(secret.status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM agent_memory WHERE owner_id=?").get(OWNER).total, 1);
  } finally { close(); }
});

test("provider page reads D1-native readiness in-process without an HTTP self-request", async () => {
  const { DB, sqlite, close } = createD1();
  const previousFetch = globalThis.fetch;
  try {
    const env = makeEnv(DB);
    env.CLOUDPILOT_ENV = "production";
    env.CLOUDPILOT_MODEL_PROVIDER = "anthropic";
    env.CLOUDPILOT_MODEL_ID = "claude-sonnet-5-5";
    env.ANTHROPIC_MODEL_ID = "claude-sonnet-5-5";
    sqlite.prepare("INSERT INTO nvidia_runtime_control (owner_id,enabled,updated_by,updated_at) VALUES (?,?,?,?)")
      .run(OWNER, 1, OWNER, new Date().toISOString());
    globalThis.fetch = async () => {
      throw new Error("provider readiness must not call the Worker over HTTP");
    };

    const response = await handleControlPlaneRequest(request("/v1/providers"), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.edge_status, "ready");
    assert.equal(body.active_provider, "anthropic");
    assert.equal(body.inference_status, "disabled");
    assert.equal(body.production_eligible, false);
    assert.equal(body.reason, "anthropic_api_key_missing");
    assert.equal(body.credential_values_exposed, false);
    assert.ok(body.providers.some((provider) => provider.id === "anthropic"));
  } finally {
    globalThis.fetch = previousFetch;
    close();
  }
});

test("provider readiness fails closed when the heartbeat query fails after schema checks", async () => {
  const { DB, close } = createD1();
  try {
    let heartbeatQueryAttempted = false;
    const failingHeartbeatDB = {
      prepare(sql) {
        if (sql.includes("SELECT id,scheduled_at FROM runtime_heartbeats WHERE id LIKE 'mem0-health:%'")) {
          return {
            async first() {
              heartbeatQueryAttempted = true;
              throw new Error("simulated heartbeat read failure");
            },
          };
        }
        return DB.prepare(sql);
      },
      batch: (...statements) => DB.batch(...statements),
    };
    const response = await handleControlPlaneRequest(
      request("/v1/providers"),
      makeEnv(failingHeartbeatDB),
    );
    assert.equal(heartbeatQueryAttempted, true, "schema checks must pass before the heartbeat query");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.edge_status, "not_ready");
    assert.equal(body.active_provider, "unconfigured");
    assert.equal(body.inference_status, "unknown");
    assert.equal(body.reason, null);
    assert.equal(body.credential_values_exposed, false);
  } finally {
    close();
  }
});

test("provider keys are written server-side as Worker Secrets and never returned", async () => {
  const { DB, close } = createD1();
  const previousFetch = globalThis.fetch;
  let savedBody;
  try {
    const env = makeEnv(DB);
    env.CLOUDFLARE_ACCOUNT_ID = "e15f135fd5ae49e30f892777aebec675";
    env.CLOUDFLARE_WORKER_SECRETS_API_TOKEN = "server-side-worker-secrets-token".padEnd(40, "z");
    globalThis.fetch = async (input, init = {}) => {
      assert.match(String(input), /\/accounts\/e15f135fd5ae49e30f892777aebec675\/workers\/scripts\/cloudpilot-edge\/secrets$/);
      if (init.method === "GET") return new Response(JSON.stringify({ success: true, result: [{ name: "ANTHROPIC_API_KEY" }] }), { status: 200 });
      savedBody = JSON.parse(init.body);
      assert.equal(init.headers.authorization, "Bearer " + env.CLOUDFLARE_WORKER_SECRETS_API_TOKEN);
      return new Response(JSON.stringify({ success: true, result: { name: savedBody.name } }), { status: 200 });
    };
    const list = await handleControlPlaneRequest(request("/v1/providers/credentials"), env);
    assert.equal((await list.json()).providers.find((item) => item.provider === "anthropic").configured, true);
    const key = "test-provider-api-key-".padEnd(28, "k");
    const response = await handleControlPlaneRequest(
      request("/v1/providers/openai/credential", { method: "PUT", body: JSON.stringify({ apiKey: key }) }),
      env,
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(savedBody.name, "OPENAI_API_KEY");
    assert.equal(savedBody.text, key);
    assert.equal(JSON.stringify(body).includes(key), false);
    assert.equal(body.selected, false);
    assert.equal(body.inference_started, false);
  } finally {
    globalThis.fetch = previousFetch;
    close();
  }
});

test("dashboard is served with a per-response CSP nonce and D1 control-plane wording", async () => {
  const first = renderControlPlaneDashboard();
  const second = renderControlPlaneDashboard();
  assert.equal(first.status, 200);
  const html = await first.text();
  const html2 = await second.text();
  const nonce = html.match(/<script nonce="([^"]+)">/)[1];
  assert.ok(first.headers.get("content-security-policy").includes("script-src 'nonce-" + nonce + "'"));
  const nonce2 = html2.match(/<script nonce="([^"]+)">/)[1];
  assert.notEqual(nonce, nonce2);
  assert.match(html, /Cloudflare D1 control plane/);
  assert.match(html, /Cloudflare-hosted models are not used/);
  assert.match(html, /Sign in with Telegram/);
  assert.match(html, /dashboard_login/);
  assert.doesNotMatch(html, /CONTROL_PLANE_API_TOKEN|CONTROL_PLANE_APPROVAL_TOKEN/);
  assert.match(html, /<meta name="color-scheme" content="light">/);
  assert.match(html, /--bg:#fafafa/);
  assert.match(html, /--olive:#5f6f52/);
  assert.match(html, /--rail:#171717/);
  assert.match(html, /--rail-w:62px/);
  assert.match(html, /--font-sans:"Poppins"/);
  assert.match(html, /--font-mono:"Space Mono"/);
  assert.match(html, /class="rail"/);
  assert.match(html, /data-pinned="false"/);
  assert.match(html, /class="topbar"/);
  assert.doesNotMatch(html, /class="topbar__left"|Private owner workspace/);
  assert.match(html, /class="topbar__right"/);
  assert.match(html, /id="connection"/);
  assert.match(html, /id="refresh"/);
  assert.match(html, /id="lock"/);
  assert.match(html, /data-tab="providers"/);
  assert.match(html, /class="movement-chart"/);
  assert.match(html, /Task volume/);
  assert.match(html, /Recent activity/);
  assert.match(html, /data-go-tab="providers"/);
  assert.match(html, /id="pinRail"/);
  assert.match(html, /class="rail-toggle" id="pinRail"/);
  assert.match(html, /aria-label="Expand navigation"/);
  assert.match(html, /\.rail:hover \+ \.rail-toggle/);
  assert.match(html, /\.rail\[data-pinned="true"\]\{width:var\(--rail-pin-w\)/);
  assert.doesNotMatch(html, /\.rail:hover,\s*\.rail\[data-pinned=/);
  assert.doesNotMatch(html, /\.rail:hover \.rail__(?:word|link|label|user-meta)/);
  assert.doesNotMatch(html, /--mint:|hero-banner|kpi-grid|--canvas:/);
  assert.doesNotMatch(html, /color-scheme:dark|content="dark"/);
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
});

test("Cloudflare Worker serves the D1 dashboard and authenticated D1 API routes without PostgreSQL", async () => {
  const { DB, close } = createD1();
  const previousFetch = globalThis.fetch;
  try {
    const env = makeEnv(DB);
    const dashboard = await worker.fetch(new Request("https://edge.test/dashboard"), env);
    assert.equal(dashboard.status, 200);
    assert.match(dashboard.headers.get("content-type"), /text\/html/);
    assert.match(await dashboard.text(), /Cloudflare D1 control plane/);
    globalThis.fetch = async () => new Response(JSON.stringify({
      service: "cloudpilot-edge", ready: true, planner: "d1-native",
      inference: { provider: "anthropic", status: "disabled" },
      autonomy: { planning_enabled: true, execution_enabled: true, runtime_enabled: true },
    }), { status: 200 });
    const response = await worker.fetch(
      new Request("https://edge.test/v1/overview", { headers: { cookie: "__Host-cloudpilot_session=" + SESSION } }),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).database.provider, "cloudflare-d1");
  } finally {
    globalThis.fetch = previousFetch;
    close();
  }
});


test("step rejection cancels the D1 task lifecycle and records an audit event", async () => {
  const { DB, sqlite, close } = createD1();
  try {
    const now = "2026-11-14T00:00:00.000Z";
    const taskId = "task-step-reject";
    const approvalId = "approval-step-reject";
    const hash = "b".repeat(64);
    await seedTask(sqlite, taskId, "unused-task-approval");
    sqlite.prepare("UPDATE tasks SET status='awaiting_provider' WHERE id=?").run(taskId);
    sqlite.prepare("UPDATE task_runs SET state='queued' WHERE task_id=?").run(taskId);
    sqlite.prepare("UPDATE execution_plans SET status='approved' WHERE task_id=?").run(taskId);
    sqlite.prepare("INSERT INTO orchestrator_step_runs (id,task_id,step_id,sequence_no,agent,tool,status,attempt_count,input_json,created_at,updated_at) VALUES (?,?,?,1,'builder','repository_write','needs_review',0,'{}',?,?)")
      .run("step-reject-row", taskId, "step-reject", now, now);
    sqlite.prepare("INSERT INTO orchestrator_step_approvals (id,task_id,step_id,owner_id,status,action_hash,action_json,created_at,expires_at) VALUES (?,?,?,?,'pending',?,'{}',?,?)")
      .run(approvalId, taskId, "step-reject", OWNER, hash, now, "2099-01-01T00:00:00.000Z");
    const response = await handleControlPlaneRequest(
      request("/v1/step-approvals/" + approvalId + "/decision", {
        method: "POST",
        body: JSON.stringify({ decision: "rejected", reason: "unsafe action", actionHashPrefix: hash.slice(0, 16) }),
      }),
      makeEnv(DB),
    );
    assert.equal(response.status, 200);
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_step_approvals WHERE id=?").get(approvalId).status, "rejected");
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_step_runs WHERE task_id=? AND step_id='step-reject'").get(taskId).status, "failed");
    assert.equal(sqlite.prepare("SELECT status FROM tasks WHERE id=?").get(taskId).status, "cancelled");
    assert.equal(sqlite.prepare("SELECT state FROM task_runs WHERE task_id=?").get(taskId).state, "cancelled");
    assert.equal(sqlite.prepare("SELECT status FROM execution_plans WHERE task_id=?").get(taskId).status, "rejected");
    assert.equal(sqlite.prepare("SELECT status FROM orchestrator_jobs WHERE task_id=?").get(taskId).status, "cancelled");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM orchestrator_events WHERE task_id=? AND event_type='orchestrator.step_rejected'").get(taskId).total, 1);
  } finally { close(); }
});