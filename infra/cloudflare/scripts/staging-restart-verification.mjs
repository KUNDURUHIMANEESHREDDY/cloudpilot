import assert from "node:assert/strict";

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error("Missing required restart-verification variable: " + name);
  return value.trim();
}

const accountId = required("CLOUDFLARE_ACCOUNT_ID");
const apiToken = required("CLOUDFLARE_API_TOKEN");
const baseUrl = required("CLOUDFLARE_STAGING_BASE_URL").replace(/\/$/, "");
const taskId = required("CLOUDPILOT_STAGING_TASK_ID");
const memoryKey = required("CLOUDPILOT_STAGING_MEMORY_KEY");
const ownerId = required("TELEGRAM_OWNER_ID");
const databaseId = "2d9e4f2f-2f3c-4f50-93d1-eed89890f80e";

async function d1(sql, params = []) {
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/d1/database/" + databaseId + "/query",
    {
      method: "POST",
      headers: { authorization: "Bearer " + apiToken, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15000),
    },
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success !== true) throw new Error("Staging D1 persistence query failed");
  return payload.result?.[0]?.results || [];
}

const checks = [
  ["task", "SELECT COUNT(*) AS total FROM tasks WHERE id=?", [taskId]],
  ["task_approval", "SELECT COUNT(*) AS total FROM task_approvals WHERE task_id=?", [taskId]],
  ["task_run", "SELECT COUNT(*) AS total FROM task_runs WHERE task_id=?", [taskId]],
  ["orchestrator_job", "SELECT COUNT(*) AS total FROM orchestrator_jobs WHERE task_id=?", [taskId]],
  ["owner_memory", "SELECT COUNT(*) AS total FROM agent_memory WHERE owner_id=? AND memory_key=?", [ownerId, memoryKey]],
];

for (const [label, sql, params] of checks) {
  const rows = await d1(sql, params);
  assert.equal(Number(rows[0]?.total), 1, label + " state did not survive the staging Worker redeploy");
}

const [healthResponse, readyResponse] = await Promise.all([
  fetch(baseUrl + "/health", { signal: AbortSignal.timeout(10000) }),
  fetch(baseUrl + "/ready", { signal: AbortSignal.timeout(10000) }),
]);
assert.equal(healthResponse.status, 200, "staging health must recover after Worker redeploy");
assert.equal(readyResponse.status, 200, "staging readiness must recover after Worker redeploy");
const health = await healthResponse.json();
const ready = await readyResponse.json();
assert.equal(health.ok, true);
assert.equal(ready.ready, true);
assert.equal(ready.planner, "d1-native");
assert.equal(ready.inference, "disabled");

console.log("STAGING_RESTART_PERSISTENCE_OK: task, approval, run, orchestrator job and owner memory survived a staging Worker redeploy.");
