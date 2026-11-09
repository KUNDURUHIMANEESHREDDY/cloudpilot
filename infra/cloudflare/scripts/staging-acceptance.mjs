import assert from "node:assert/strict";

const baseUrl = required("CLOUDFLARE_STAGING_BASE_URL").replace(/\/$/, "");
const botToken = required("TELEGRAM_BOT_TOKEN");
const webhookSecret = required("TELEGRAM_WEBHOOK_SECRET");
const accountId = required("CLOUDFLARE_ACCOUNT_ID");
const apiToken = required("CLOUDFLARE_API_TOKEN");
const databaseId = "2d9e4f2f-2f3c-4f50-93d1-eed89890f80e";
const ownerId = Number(required("TELEGRAM_OWNER_ID"));
assert.ok(Number.isSafeInteger(ownerId) && ownerId > 0, "TELEGRAM_OWNER_ID must be a positive Telegram numeric ID");

let nextUpdateId = Date.now() * 10;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error("Missing required staging environment variable: " + name);
  return value.trim();
}

async function d1(sql, params = []) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + apiToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) throw new Error("Staging D1 query failed with HTTP " + response.status);
  const payload = await response.json();
  if (!payload.success) throw new Error("Staging D1 rejected an acceptance query");
  return payload.result?.[0]?.results ?? [];
}

async function waitFor(label, read, verify, timeoutMs = 30000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await read();
    if (verify(last)) return last;
    await pause(500);
  }
  throw new Error("Timed out waiting for staging acceptance condition: " + label + "; last state=" + JSON.stringify(last));
}

async function postTelegramUpdate(text, updateId) {
  const update = {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: ownerId, is_bot: false, first_name: "CloudPilot staging acceptance" },
      chat: { id: ownerId, type: "private" },
      date: Math.floor(Date.now() / 1000),
      text,
    },
  };
  const response = await fetch(baseUrl + "/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": webhookSecret,
    },
    body: JSON.stringify(update),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 202, "staging webhook must accept a signed synthetic Telegram update");
  const payload = await response.json();
  assert.equal(payload.ok, true);
}

async function postCommand(text) {
  const updateId = ++nextUpdateId;
  await postTelegramUpdate(text, updateId);
  await waitFor("Telegram command reply delivered " + updateId, async () =>
    d1("SELECT status FROM telegram_reply_outbox WHERE update_id=?", [String(updateId)]),
    (rows) => rows.length === 1 && rows[0].status === "sent");
  return updateId;
}

async function createTask(label, duplicate = false) {
  const updateId = ++nextUpdateId;
  const taskId = "tg-" + updateId;
  const text = "/task " + label + " [" + updateId + "]";
  await postTelegramUpdate(text, updateId);
  if (duplicate) await postTelegramUpdate(text, updateId);

  const joined = await waitFor("task and approval persistence " + taskId, async () =>
    d1(
      "SELECT t.id,t.status,a.id AS approval_id,a.status AS approval_status FROM tasks t JOIN task_approvals a ON a.task_id=t.id WHERE t.id=?",
      [taskId],
    ), (rows) => rows.length === 1 && rows[0].approval_id);
  assert.equal(joined.length, 1);
  assert.equal(joined[0].status, "waiting_approval");
  assert.equal(joined[0].approval_status, "pending");

  await waitFor("Telegram reply outbox sent " + updateId, async () =>
    d1("SELECT status FROM telegram_reply_outbox WHERE update_id=?", [String(updateId)]),
    (rows) => rows.length === 1 && rows[0].status === "sent");

  if (duplicate) {
    const countChecks = [
      ["tasks", "SELECT COUNT(*) AS total FROM tasks WHERE id=?", taskId],
      ["task_approvals", "SELECT COUNT(*) AS total FROM task_approvals WHERE task_id=?", taskId],
      ["task_runs", "SELECT COUNT(*) AS total FROM task_runs WHERE task_id=?", taskId],
      ["execution_plans", "SELECT COUNT(*) AS total FROM execution_plans WHERE task_id=?", taskId],
      ["orchestrator_jobs", "SELECT COUNT(*) AS total FROM orchestrator_jobs WHERE task_id=?", taskId],
      ["telegram_reply_outbox", "SELECT COUNT(*) AS total FROM telegram_reply_outbox WHERE update_id=?", String(updateId)],
      ["inbound_events", "SELECT COUNT(*) AS total FROM inbound_events WHERE source='telegram' AND source_event_id=?", String(updateId)],
    ];
    for (const [table, sql, value] of countChecks) {
      const rows = await d1(sql, [value]);
      assert.equal(Number(rows[0]?.total), 1, "duplicate delivery must create exactly one " + table + " record");
    }
  }
  return { taskId, approvalId: joined[0].approval_id };
}

async function main() {
  const chatResponse = await fetch(
    `https://api.telegram.org/bot${botToken}/getChat?chat_id=${ownerId}`,
    { signal: AbortSignal.timeout(10000) },
  );
  const chatPayload = await chatResponse.json();
  if (!chatResponse.ok || chatPayload.ok !== true) {
    throw new Error("Open the dedicated staging bot in Telegram and send /start before running staging acceptance");
  }

  const health = await fetch(baseUrl + "/health", { signal: AbortSignal.timeout(10000) });
  assert.equal(health.status, 200, "staging /health must return 200");
  const ready = await fetch(baseUrl + "/ready", { signal: AbortSignal.timeout(10000) });
  assert.equal(ready.status, 200, "staging /ready must return 200 after migration 0010");
  const readiness = await ready.json();
  assert.equal(readiness.ready, true);
  assert.equal(readiness.planner, "d1-native");
  assert.equal(readiness.inference, "disabled");

  const duplicateTask = await createTask("staging duplicate-delivery recovery acceptance", true);
  await postCommand("/approve " + duplicateTask.approvalId + " staging-acceptance-approved");
  const approved = await waitFor("approved task remains blocked " + duplicateTask.taskId, async () =>
    d1(
      "SELECT t.status,a.status AS approval_status,r.state AS run_state,p.status AS plan_status,j.status AS job_status FROM tasks t JOIN task_approvals a ON a.task_id=t.id JOIN task_runs r ON r.task_id=t.id JOIN execution_plans p ON p.task_id=t.id JOIN orchestrator_jobs j ON j.task_id=t.id WHERE t.id=?",
      [duplicateTask.taskId],
    ), (rows) => rows.length === 1 && rows[0].approval_status === "approved");
  assert.deepEqual(
    {
      task: approved[0].status,
      approval: approved[0].approval_status,
      run: approved[0].run_state,
      plan: approved[0].plan_status,
      job: approved[0].job_status,
    },
    { task: "awaiting_provider", approval: "approved", run: "awaiting_provider", plan: "approved", job: "blocked" },
    "approval must be recorded but must not dispatch execution while inference is disabled",
  );

  const stepLedger = await d1("SELECT COUNT(*) AS total FROM orchestrator_step_runs WHERE task_id=?", [duplicateTask.taskId]);
  assert.equal(Number(stepLedger[0]?.total), 0, "approval must not create or dispatch agent steps while execution gates are disabled");

  const rejectedTask = await createTask("staging rejection acceptance");
  await postCommand("/reject " + rejectedTask.approvalId + " staging-acceptance-rejected");
  const rejected = await waitFor("rejected task is cancelled " + rejectedTask.taskId, async () =>
    d1(
      "SELECT t.status,a.status AS approval_status,r.state AS run_state,p.status AS plan_status,j.status AS job_status FROM tasks t JOIN task_approvals a ON a.task_id=t.id JOIN task_runs r ON r.task_id=t.id JOIN execution_plans p ON p.task_id=t.id JOIN orchestrator_jobs j ON j.task_id=t.id WHERE t.id=?",
      [rejectedTask.taskId],
    ), (rows) => rows.length === 1 && rows[0].approval_status === "rejected");
  assert.deepEqual(
    {
      task: rejected[0].status,
      approval: rejected[0].approval_status,
      run: rejected[0].run_state,
      plan: rejected[0].plan_status,
      job: rejected[0].job_status,
    },
    { task: "cancelled", approval: "rejected", run: "cancelled", plan: "rejected", job: "cancelled" },
  );

  console.log("STAGING_ACCEPTANCE_OK: health, readiness, task creation, approval, rejection, duplicate-delivery recovery, D1 persistence and execution lock verified.");
  console.log("Synthetic acceptance messages were delivered to the staging Telegram chat. No inference or production resource was used; agent dispatch remained locked.");
}

main().catch((error) => {
  console.error("STAGING_ACCEPTANCE_FAILED:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
