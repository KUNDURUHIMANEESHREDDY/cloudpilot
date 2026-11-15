import { enqueueMem0Memory, forgetMem0Memory } from "./memory-lifecycle.mjs";

const API_ORIGIN = "https://api.cloudflare.com/client/v4";
const SCRIPT_NAME = "cloudpilot-edge";
const PROVIDER_SECRET_BINDINGS = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "google-gemini": "GOOGLE_GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "nvidia-nim": "NVIDIA_NIM_API_KEY",
  "custom-openai-compatible": "CUSTOM_OPENAI_COMPATIBLE_API_KEY",
});

class ControlPlaneError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const SESSION_COOKIE = "__Host-cloudpilot_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_TTL_MS = 5 * 60 * 1000;
const LOGIN_CODE_PATTERN = /^[A-F0-9]{32}$/;
const json = (value, status = 200, extraHeaders = {}) => new Response(JSON.stringify(value), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  },
});
function requireSameOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (origin !== url.origin || (fetchSite && fetchSite !== "same-origin")) throw new ControlPlaneError(403, "same_origin_request_required");
}
function readSessionCookie(request) {
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === SESSION_COOKIE) return part.slice(separator + 1).trim();
  }
  return "";
}
function sessionCookie(value, maxAge = 0) {
  return SESSION_COOKIE + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + String(maxAge);
}
async function digestHex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function randomHex(bytes) {
  const random = new Uint8Array(bytes);
  crypto.getRandomValues(random);
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}
async function authenticate(request, env) {
  const token = readSessionCookie(request);
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new ControlPlaneError(401, "unauthorized");
  const owner = ownerIdFrom(env);
  const tokenHash = await digestHex(token);
  const now = new Date().toISOString();
  const session = await env.DB.prepare("SELECT owner_id,expires_at FROM control_plane_sessions WHERE token_hash=? AND owner_id=? AND revoked_at IS NULL AND expires_at>?").bind(tokenHash, owner, now).first();
  if (!session) throw new ControlPlaneError(401, "session_expired_or_invalid");
  return { owner_id: owner, expires_at: session.expires_at, token_hash: tokenHash };
}
async function startTelegramLogin(request, env) {
  requireSameOrigin(request);
  const owner = ownerIdFrom(env);
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || typeof env.EVENTS?.send !== "function") throw new ControlPlaneError(503, "telegram_login_not_configured");
  const nowMs = Date.now(), now = new Date(nowMs).toISOString(), recentSince = new Date(nowMs - 60_000).toISOString();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS total FROM control_plane_login_challenges WHERE owner_id=? AND status='pending' AND created_at>?").bind(owner, recentSince).first();
  if (Number(recent?.total || 0) >= 3) throw new ControlPlaneError(429, "too_many_login_requests");
  await env.DB.prepare("UPDATE control_plane_login_challenges SET status='expired' WHERE owner_id=? AND status='pending' AND expires_at<=?").bind(owner, now).run();
  const id = crypto.randomUUID(), code = randomHex(16), expiresAt = new Date(nowMs + LOGIN_TTL_MS).toISOString();
  await env.DB.prepare("INSERT INTO control_plane_login_challenges (id,owner_id,code_hash,status,created_at,expires_at) VALUES (?,?,?,'pending',?,?)").bind(id, owner, await digestHex(code), now, expiresAt).run();
  return json({ challenge_id:id, code, command:"/dashboard_login "+code, expires_at:expiresAt, expires_in_seconds:300 }, 201);
}
async function pollTelegramLogin(request, env) {
  requireSameOrigin(request);
  const owner = ownerIdFrom(env), body = await readJson(request);
  const id = requiredText(body.challenge_id, "challenge_id", 64), code = requiredText(body.code, "code", 32).toUpperCase();
  if (!/^[0-9a-f-]{36}$/i.test(id) || !LOGIN_CODE_PATTERN.test(code)) throw new ControlPlaneError(400, "invalid_dashboard_login_challenge");
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const challenge = await env.DB.prepare("SELECT id,code_hash,status,expires_at,attempts FROM control_plane_login_challenges WHERE id=? AND owner_id=?").bind(id, owner).first();
  if (!challenge) throw new ControlPlaneError(404, "dashboard_login_not_found");
  if (Date.parse(challenge.expires_at) <= nowMs || challenge.status === "expired") {
    if (challenge.status === "pending") await env.DB.prepare("UPDATE control_plane_login_challenges SET status='expired' WHERE id=? AND status='pending'").bind(id).run();
    throw new ControlPlaneError(410, "dashboard_login_expired");
  }
  if (challenge.status === "consumed") throw new ControlPlaneError(409, "dashboard_login_already_used");
  if (!constantTimeEqual(await digestHex(code), String(challenge.code_hash))) {
    await env.DB.prepare("UPDATE control_plane_login_challenges SET attempts=attempts+1,status=CASE WHEN attempts+1>=5 THEN 'expired' ELSE status END WHERE id=? AND owner_id=? AND status IN ('pending','approved') AND attempts<5").bind(id, owner).run();
    throw new ControlPlaneError(401, "invalid_dashboard_login_code");
  }
  if (challenge.status === "pending") return json({status:"pending"});
  if (challenge.status !== "approved") throw new ControlPlaneError(409, "dashboard_login_not_approved");
  const sessionToken = randomHex(32).toLowerCase(), tokenHash = await digestHex(sessionToken), expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
  const consumed = await env.DB.prepare("UPDATE control_plane_login_challenges SET status='consumed' WHERE id=? AND owner_id=? AND status='approved' AND expires_at>?").bind(id, owner, now).run();
  if (Number(consumed?.meta?.changes || 0) !== 1) throw new ControlPlaneError(409, "dashboard_login_concurrently_consumed");
  await env.DB.prepare("INSERT INTO control_plane_sessions (token_hash,owner_id,created_at,expires_at,last_seen_at) VALUES (?,?,?,?,?)").bind(tokenHash, owner, now, expiresAt, now).run();
  return json({status:"authenticated",expires_at:expiresAt}, 200, {"set-cookie":sessionCookie(sessionToken, Math.floor(SESSION_TTL_MS / 1000))});
}
export async function approveDashboardLogin(env, code, updateId) {
  const value = String(code || "").toUpperCase();
  if (!LOGIN_CODE_PATTERN.test(value) || !env.DB || typeof env.DB.prepare !== "function") return false;
  const owner = ownerIdFrom(env), now = new Date().toISOString();
  const result = await env.DB.prepare("UPDATE control_plane_login_challenges SET status='approved',approved_at=?,approved_update_id=? WHERE code_hash=? AND owner_id=? AND status='pending' AND expires_at>?").bind(now, String(updateId || ""), await digestHex(value), owner, now).run();
  return Number(result?.meta?.changes || 0) === 1;
}
function constantTimeEqual(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string" || supplied.length !== expected.length) return false;
  let mismatch = 0;
  for (let index = 0; index < supplied.length; index++) mismatch |= supplied.charCodeAt(index) ^ expected.charCodeAt(index);
  return mismatch === 0;
}
function ownerIdFrom(env) {
  const ownerId = String(env.TELEGRAM_OWNER_ID || "").trim();
  if (!/^[0-9]{1,32}$/.test(ownerId)) throw new ControlPlaneError(503, "owner_identity_not_configured");
  return ownerId;
}

async function readJson(request) {
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    throw new ControlPlaneError(415, "content_type_must_be_application_json");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 65536) throw new ControlPlaneError(413, "request_too_large");
  let body;
  try { body = JSON.parse(raw); } catch { throw new ControlPlaneError(400, "invalid_json"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ControlPlaneError(400, "invalid_json_object");
  return body;
}
function limitFrom(url, fallback = 50, maximum = 100) {
  const limit = Number(url.searchParams.get("limit") || fallback);
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) throw new ControlPlaneError(400, "invalid_limit");
  return limit;
}
function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) throw new ControlPlaneError(400, "invalid_" + field);
  return value.trim();
}
function looksLikeSecret(value) {
  return /(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|[0-9]{8,12}:[A-Za-z0-9_-]{30,}|AIza[A-Za-z0-9_-]{30,}|Bearer\s+[A-Za-z0-9._~-]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(value);
}
async function edgeReadiness(env) {
  const base = String(env.CLOUDPILOT_EDGE_URL || "https://cloudpilot-edge.himaneeshreddyk.workers.dev").trim();
  let endpoint;
  try {
    endpoint = new URL("/ready", base);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error("invalid_url");
  } catch { throw new ControlPlaneError(503, "edge_readiness_url_invalid"); }
  try {
    const response = await fetch(endpoint, { method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(8000) });
    const result = await response.json();
    if (!response.ok || result?.service !== "cloudpilot-edge") throw new Error("not_ready");
    return result;
  } catch { throw new ControlPlaneError(503, "edge_readiness_unavailable"); }
}
function secretApiConfig(env) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const token = typeof env.CLOUDFLARE_WORKER_SECRETS_API_TOKEN === "string" ? env.CLOUDFLARE_WORKER_SECRETS_API_TOKEN : "";
  return { accountId, token, configured: /^[a-f0-9]{32}$/i.test(accountId) && token.length >= 32 };
}
async function secretApiRequest(env, method, body) {
  const config = secretApiConfig(env);
  if (!config.configured) throw new ControlPlaneError(503, "provider_secret_management_not_configured");
  const path = "/accounts/" + config.accountId + "/workers/scripts/" + SCRIPT_NAME + "/secrets";
  let response;
  try {
    response = await fetch(API_ORIGIN + path, {
      method,
      headers: { authorization: "Bearer " + config.token, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch { throw new ControlPlaneError(503, "provider_secret_api_unavailable"); }
  let payload;
  try { payload = await response.json(); } catch { throw new ControlPlaneError(503, "provider_secret_api_invalid_response"); }
  if (!response.ok || payload?.success !== true) throw new ControlPlaneError(503, "provider_secret_api_rejected");
  return payload.result;
}
async function listProviderCredentials(env) {
  if (!secretApiConfig(env).configured) return { management_ready: false, providers: [], credential_values_exposed: false };
  const result = await secretApiRequest(env, "GET");
  const names = new Set((Array.isArray(result) ? result : []).map((item) => String(item?.name || "")));
  return {
    management_ready: true,
    providers: Object.entries(PROVIDER_SECRET_BINDINGS).map(([provider, binding]) => ({ provider, binding, configured: names.has(binding) })),
    credential_values_exposed: false,
  };
}
async function saveProviderCredential(env, provider, apiKey) {
  const binding = PROVIDER_SECRET_BINDINGS[provider];
  if (!binding) throw new ControlPlaneError(404, "provider_not_supported");
  if (typeof apiKey !== "string" || apiKey.trim().length < 16 || apiKey.length > 4096 || /[\u0000-\u001f\u007f]/.test(apiKey)) {
    throw new ControlPlaneError(400, "invalid_provider_api_key");
  }
  await secretApiRequest(env, "PUT", { name: binding, type: "secret_text", text: apiKey.trim() });
  return { provider, binding, configured: true };
}
async function decideTaskApproval(env, id, owner, decision, reason, now) {
  const approval = await env.DB.prepare("SELECT id,task_id,status,expires_at FROM task_approvals WHERE id=? AND owner_id=?").bind(id, owner).first();
  if (!approval) throw new ControlPlaneError(404, "approval_not_found");
  if (approval.status !== "pending") throw new ControlPlaneError(409, "approval_already_" + approval.status);
  if (approval.expires_at <= now) throw new ControlPlaneError(409, "approval_expired");
  const approved = decision === "approved";
  const taskStatus = approved ? "awaiting_provider" : "cancelled";
  const planStatus = approved ? "approved" : "rejected";
  const jobStatus = approved ? "blocked" : "cancelled";
  const jobReason = approved ? "Owner approved; execution remains subject to provider, entitlement, and runtime gates." : "Owner rejected the task.";
  const guard = "EXISTS (SELECT 1 FROM task_approvals WHERE id=? AND status=? AND decision_reason=?)";
  const statements = [
    env.DB.prepare("UPDATE task_approvals SET status=?,decision_reason=?,decided_at=? WHERE id=? AND owner_id=? AND status='pending' AND expires_at>?")
      .bind(decision, reason, now, id, owner, now),
    env.DB.prepare("UPDATE tasks SET status=?,updated_at=? WHERE id=? AND " + guard).bind(taskStatus, now, approval.task_id, id, decision, reason),
    env.DB.prepare("UPDATE task_runs SET state=?,updated_at=? WHERE task_id=? AND " + guard).bind(taskStatus, now, approval.task_id, id, decision, reason),
    env.DB.prepare("UPDATE execution_plans SET status=?,updated_at=? WHERE task_id=? AND " + guard).bind(planStatus, now, approval.task_id, id, decision, reason),
    env.DB.prepare("UPDATE orchestrator_jobs SET status=?,last_error=?,updated_at=? WHERE task_id=? AND " + guard).bind(jobStatus, jobReason, now, approval.task_id, id, decision, reason),
    env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) SELECT ?,?,?,? WHERE " + guard)
      .bind(approval.task_id, "task.approval_" + decision, "Owner " + decision + " task execution: " + reason, now, id, decision, reason),
    env.DB.prepare("INSERT INTO task_run_events (run_id,event_type,detail,created_at) SELECT r.id,?,?,? FROM task_runs r WHERE r.task_id=? AND " + guard + " AND NOT EXISTS (SELECT 1 FROM task_run_events e WHERE e.run_id=r.id AND e.event_type=?)")
      .bind("run.approval_" + decision, "Owner " + decision + " task execution: " + reason, now, approval.task_id, id, decision, reason, "run.approval_" + decision),
    env.DB.prepare("INSERT INTO orchestrator_events (job_id,task_id,event_type,detail,created_at) SELECT j.id,j.task_id,?,?,? FROM orchestrator_jobs j WHERE j.task_id=? AND " + guard + " AND NOT EXISTS (SELECT 1 FROM orchestrator_events e WHERE e.job_id=j.id AND e.event_type=?)")
      .bind("orchestrator.approval_" + decision, jobReason, now, approval.task_id, id, decision, reason, "orchestrator.approval_" + decision),
  ];
  const results = await env.DB.batch(statements);
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) throw new ControlPlaneError(409, "approval_concurrently_changed");
  let dispatchQueued = false;
  if (approved && typeof env.EVENTS?.send === "function") {
    try {
      await env.EVENTS.send({ type: "orchestrator.dispatch", ownerId: owner, taskId: approval.task_id, reason: "dashboard_task_approval", queuedAt: now });
      dispatchQueued = true;
    } catch { /* The existing scheduled dispatcher can recover the approved task. */ }
  }
  return { approval: { id, task_id: approval.task_id, status: decision }, dispatch_queued: dispatchQueued };
}
async function decideStepApproval(env, id, owner, decision, hashPrefix, reason, now) {
  if (!/^[0-9a-f]{16,64}$/i.test(hashPrefix)) throw new ControlPlaneError(400, "invalid_action_hash_prefix");
  const approval = await env.DB.prepare(
    "SELECT a.id,a.task_id,a.step_id,a.status,a.action_hash,a.expires_at,s.status AS step_status " +
    "FROM orchestrator_step_approvals a JOIN orchestrator_step_runs s ON s.task_id=a.task_id AND s.step_id=a.step_id WHERE a.id=? AND a.owner_id=?"
  ).bind(id, owner).first();
  if (!approval) throw new ControlPlaneError(404, "step_approval_not_found");
  if (approval.status !== "pending") throw new ControlPlaneError(409, "step_approval_already_" + approval.status);
  if (approval.step_status !== "needs_review") throw new ControlPlaneError(409, "step_not_waiting_for_review");
  if (approval.expires_at <= now) throw new ControlPlaneError(409, "step_approval_expired");
  if (!String(approval.action_hash).toLowerCase().startsWith(hashPrefix.toLowerCase())) throw new ControlPlaneError(409, "action_hash_mismatch");
  const approved = decision === "approved";
  const guard = "EXISTS (SELECT 1 FROM orchestrator_step_approvals WHERE id=? AND status=? AND decision_reason=?)";
  const statements = [
    env.DB.prepare("UPDATE orchestrator_step_approvals SET status=?,decision_reason=?,decided_at=? WHERE id=? AND owner_id=? AND status='pending' AND expires_at>? AND action_hash LIKE ?")
      .bind(decision, reason, now, id, owner, now, hashPrefix + "%"),
    env.DB.prepare("UPDATE orchestrator_step_runs SET status=?,last_error=?,updated_at=? WHERE task_id=? AND step_id=? AND status='needs_review' AND " + guard)
      .bind(approved ? "retry" : "failed", approved ? null : "Owner rejected this exact step action: " + reason, now, approval.task_id, approval.step_id, id, decision, reason),
    env.DB.prepare("UPDATE orchestrator_jobs SET status=?,last_error=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE task_id=? AND " + guard)
      .bind(approved ? "blocked" : "cancelled", approved ? null : "Owner rejected step " + approval.step_id + ": " + reason, now, approval.task_id, id, decision, reason),
  ];
  if (!approved) statements.push(
    env.DB.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=? AND status IN ('awaiting_provider','running') AND " + guard).bind(now, approval.task_id, id, decision, reason),
    env.DB.prepare("UPDATE task_runs SET state='cancelled',updated_at=? WHERE task_id=? AND state IN ('awaiting_provider','running','queued') AND " + guard).bind(now, approval.task_id, id, decision, reason),
    env.DB.prepare("UPDATE execution_plans SET status='rejected',updated_at=? WHERE task_id=? AND status='approved' AND " + guard).bind(now, approval.task_id, id, decision, reason),
  );
  statements.push(env.DB.prepare("INSERT INTO orchestrator_events (job_id,task_id,event_type,detail,created_at) SELECT j.id,j.task_id,?,?,? FROM orchestrator_jobs j WHERE j.task_id=? AND " + guard)
    .bind("orchestrator.step_" + decision, JSON.stringify({ step_id: approval.step_id, approval_id: id, action_hash: approval.action_hash, reason }), now, approval.task_id, id, decision, reason));
  const results = await env.DB.batch(statements);
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) throw new ControlPlaneError(409, "step_approval_concurrently_changed");
  let dispatchQueued = false;
  if (approved && typeof env.EVENTS?.send === "function") {
    try {
      await env.EVENTS.send({ type: "orchestrator.dispatch", ownerId: owner, taskId: approval.task_id, reason: "dashboard_step_approval", queuedAt: now });
      dispatchQueued = true;
    } catch { /* The existing scheduled dispatcher can recover an approved step. */ }
  }
  return { approval: { id, task_id: approval.task_id, step_id: approval.step_id, status: decision, action_hash: approval.action_hash }, dispatch_queued: dispatchQueued };
}
async function overview(env, owner) {
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const dayMs = 24 * 60 * 60 * 1000;
  const todayStart = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const weekStart = new Date(todayStart - 6 * dayMs).toISOString();
  const previousWeekStart = new Date(todayStart - 13 * dayMs).toISOString();

  const [counts, taskVolume, recentTasks, recentActivity, dailyTasks] = await Promise.all([
    env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM tasks WHERE owner_id=?) AS tasks," +
      "(SELECT COUNT(*) FROM task_approvals WHERE owner_id=? AND status='pending' AND expires_at>?) AS pending_task_approvals," +
      "(SELECT COUNT(*) FROM orchestrator_step_approvals WHERE owner_id=? AND status='pending' AND expires_at>?) AS pending_step_approvals," +
      "(SELECT COUNT(*) FROM agent_memory WHERE owner_id=? AND (expires_at IS NULL OR expires_at>?)) AS memories," +
      "(SELECT COUNT(*) FROM orchestrator_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.owner_id=? AND j.status IN ('pending','retry','leased','blocked')) AS active_jobs," +
      "(SELECT COUNT(*) FROM orchestrator_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.owner_id=? AND j.status='dead_letter') AS dead_letter_jobs"
    ).bind(owner, owner, now, owner, now, owner, now, owner, owner).first(),
    env.DB.prepare(
      "SELECT " +
      "(SELECT COUNT(*) FROM tasks WHERE owner_id=? AND created_at>=? AND created_at<=?) AS tasks_last_7d," +
      "(SELECT COUNT(*) FROM tasks WHERE owner_id=? AND created_at>=? AND created_at<?) AS tasks_previous_7d"
    ).bind(owner, weekStart, now, owner, previousWeekStart, weekStart).first(),
    env.DB.prepare(
      "SELECT t.id,t.description,t.status,t.created_at,t.updated_at,r.state AS run_state " +
      "FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id " +
      "WHERE t.owner_id=? ORDER BY t.created_at DESC LIMIT 5"
    ).bind(owner).all(),
    env.DB.prepare(
      "SELECT event_type,detail,created_at,event_source,task_id,task_description FROM (" +
      "SELECT e.event_type,e.detail,e.created_at,'task' AS event_source,t.id AS task_id,t.description AS task_description " +
      "FROM task_events e JOIN tasks t ON t.id=e.task_id WHERE t.owner_id=? " +
      "UNION ALL " +
      "SELECT e.event_type,e.detail,e.created_at,'run' AS event_source,t.id AS task_id,t.description AS task_description " +
      "FROM task_run_events e JOIN task_runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id WHERE t.owner_id=? " +
      "UNION ALL " +
      "SELECT e.event_type,e.detail,e.created_at,'orchestrator' AS event_source,t.id AS task_id,t.description AS task_description " +
      "FROM orchestrator_events e JOIN tasks t ON t.id=e.task_id WHERE t.owner_id=?" +
      ") AS activity ORDER BY created_at DESC LIMIT 8"
    ).bind(owner, owner, owner).all(),
    env.DB.prepare(
      "SELECT substr(created_at,1,10) AS day,COUNT(*) AS total FROM tasks " +
      "WHERE owner_id=? AND created_at>=? AND created_at<=? " +
      "GROUP BY substr(created_at,1,10) ORDER BY day ASC"
    ).bind(owner, weekStart, now).all(),
  ]);

  const dailyCounts = new Map((dailyTasks?.results || []).map((row) => [String(row.day), Number(row.total || 0)]));
  const activityByDay = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(todayStart - (6 - index) * dayMs);
    const key = date.toISOString().slice(0, 10);
    return {
      day: key,
      label: date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
      count: dailyCounts.get(key) || 0,
    };
  });

  let ready = null;
  try { ready = await edgeReadiness(env); } catch {}
  return {
    database: { status: "connected", provider: "cloudflare-d1", database_id: String(env.CLOUDPILOT_D1_DATABASE_ID || "configured") },
    counts: { ...(counts || {}), ...(taskVolume || {}) },
    readiness: ready ? {
      edge_ready: ready.ready === true,
      planner: ready.planner || env.CLOUDPILOT_PLANNER_MODE || "unknown",
      inference: ready.inference || null,
      autonomy: ready.autonomy || null,
      memory: ready.memory || null,
    } : { edge_ready: false, reason: "edge_readiness_unavailable" },
    recent_tasks: recentTasks?.results || [],
    recent_activity: recentActivity?.results || [],
    activity_by_day: activityByDay,
  };
}
async function handleApi(request, env) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  if (!env.DB || typeof env.DB.prepare !== "function") throw new ControlPlaneError(503, "d1_binding_unavailable");
  if (request.method === "POST" && url.pathname === "/v1/auth/telegram/start") return startTelegramLogin(request, env);
  if (request.method === "POST" && url.pathname === "/v1/auth/telegram/poll") return pollTelegramLogin(request, env);
  if (request.method === "GET" && url.pathname === "/v1/auth/session") {
    const session = await authenticate(request, env);
    return json({ authenticated:true, expires_at:session.expires_at });
  }
  const session = await authenticate(request, env);
  if (["POST","PUT","DELETE"].includes(request.method)) requireSameOrigin(request);
  const owner = session.owner_id;
  if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE control_plane_sessions SET revoked_at=? WHERE token_hash=? AND owner_id=? AND revoked_at IS NULL").bind(now, session.token_hash, owner).run();
    return json({ logged_out:true }, 200, { "set-cookie":sessionCookie("",0) });
  }

  if (request.method === "GET" && url.pathname === "/v1/overview") return json(await overview(env, owner));
  if (request.method === "GET" && url.pathname === "/v1/providers") {
    const ready = await edgeReadiness(env);
    const inference = ready.inference && typeof ready.inference === "object" ? ready.inference : {};
    return json({
      edge_status: ready.ready === true ? "ready" : "not_ready",
      active_provider: inference.provider || "unconfigured",
      inference_status: inference.status || "unknown",
      production_eligible: inference.production_eligible === true,
      reason: inference.reason || null,
      providers: Array.isArray(inference.catalog) ? inference.catalog : [],
      credential_management: "cloudflare_worker_secrets_api",
      credential_values_exposed: false,
      cloudflare_models_used: false,
    });
  }
  if (request.method === "GET" && url.pathname === "/v1/providers/credentials") {
    try { return json(await listProviderCredentials(env)); }
    catch (error) {
      if (error instanceof ControlPlaneError) return json({ management_ready: false, error: error.code, providers: [], credential_values_exposed: false });
      return json({ management_ready: false, error: "provider_credential_status_unavailable", providers: [], credential_values_exposed: false });
    }
  }
  if (request.method === "PUT" && parts.length === 4 && parts[0] === "v1" && parts[1] === "providers" && parts[3] === "credential") {
    const body = await readJson(request);
    const saved = await saveProviderCredential(env, parts[2], body.apiKey);
    return json({ saved: true, ...saved, selected: false, inference_started: false, credential_value_returned: false });
  }
  if (request.method === "GET" && url.pathname === "/v1/tasks") {
    const result = await env.DB.prepare(
      "SELECT t.id,t.description,t.status,t.created_at,t.updated_at,r.state AS run_state,r.attempt_count,r.max_attempts,r.last_error," +
      "(SELECT COUNT(*) FROM orchestrator_step_runs s WHERE s.task_id=t.id) AS step_count " +
      "FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id WHERE t.owner_id=? ORDER BY t.created_at DESC LIMIT ?"
    ).bind(owner, limitFrom(url, 50, 100)).all();
    return json({ tasks: result?.results || [] });
  }
  if (request.method === "GET" && parts.length === 4 && parts[0] === "v1" && parts[1] === "tasks" && parts[3] === "events") {
    const task = await env.DB.prepare("SELECT id FROM tasks WHERE id=? AND owner_id=?").bind(parts[2], owner).first();
    if (!task) throw new ControlPlaneError(404, "task_not_found");
    const [tasks, runs, orchestrator] = await Promise.all([
      env.DB.prepare("SELECT event_type,detail,created_at FROM task_events WHERE task_id=? ORDER BY created_at DESC LIMIT 100").bind(parts[2]).all(),
      env.DB.prepare("SELECT e.event_type,e.detail,e.created_at FROM task_run_events e JOIN task_runs r ON r.id=e.run_id WHERE r.task_id=? ORDER BY e.created_at DESC LIMIT 100").bind(parts[2]).all(),
      env.DB.prepare("SELECT event_type,detail,created_at FROM orchestrator_events WHERE task_id=? ORDER BY created_at DESC LIMIT 100").bind(parts[2]).all(),
    ]);
    const events = [
      ...(tasks?.results || []).map((item) => ({ ...item, source: "task" })),
      ...(runs?.results || []).map((item) => ({ ...item, source: "run" })),
      ...(orchestrator?.results || []).map((item) => ({ ...item, source: "orchestrator" })),
    ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 150);
    return json({ events });
  }
  if (request.method === "GET" && url.pathname === "/v1/approvals") {
    const now = new Date().toISOString();
    const [tasks, steps] = await Promise.all([
      env.DB.prepare("SELECT a.id,a.task_id,a.status,a.created_at,a.expires_at,t.description FROM task_approvals a JOIN tasks t ON t.id=a.task_id WHERE a.owner_id=? AND a.status='pending' AND a.expires_at>? ORDER BY a.created_at LIMIT 100").bind(owner, now).all(),
      env.DB.prepare("SELECT a.id,a.task_id,a.step_id,a.status,a.action_hash,a.created_at,a.expires_at,s.agent,s.tool,s.status AS step_status,t.description FROM orchestrator_step_approvals a JOIN orchestrator_step_runs s ON s.task_id=a.task_id AND s.step_id=a.step_id JOIN tasks t ON t.id=a.task_id WHERE a.owner_id=? AND a.status='pending' AND a.expires_at>? ORDER BY a.created_at LIMIT 100").bind(owner, now).all(),
    ]);
    return json({ tasks: tasks?.results || [], steps: steps?.results || [] });
  }
  if (request.method === "POST" && parts.length === 4 && parts[0] === "v1" && parts[1] === "approvals" && parts[3] === "decision") {
    const body = await readJson(request);
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") throw new ControlPlaneError(400, "invalid_decision");
    return json(await decideTaskApproval(env, parts[2], owner, decision, requiredText(body.reason, "reason", 500), new Date().toISOString()));
  }
  if (request.method === "POST" && parts.length === 4 && parts[0] === "v1" && parts[1] === "step-approvals" && parts[3] === "decision") {
    const body = await readJson(request);
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") throw new ControlPlaneError(400, "invalid_decision");
    return json(await decideStepApproval(env, parts[2], owner, decision, requiredText(body.actionHashPrefix, "action_hash_prefix", 64), requiredText(body.reason, "reason", 500), new Date().toISOString()));
  }
  if (request.method === "GET" && url.pathname === "/v1/memory") {
    const query = String(url.searchParams.get("q") || "").trim().slice(0, 120);
    const result = await env.DB.prepare(
      "SELECT id,memory_key,memory_value,source,created_at,updated_at,expires_at FROM agent_memory " +
      "WHERE owner_id=? AND (expires_at IS NULL OR expires_at>?) AND (?='' OR instr(lower(memory_key || ' ' || memory_value),lower(?))>0) " +
      "ORDER BY updated_at DESC LIMIT ?"
    ).bind(owner, new Date().toISOString(), query, query, limitFrom(url, 50, 100)).all();
    return json({ memories: result?.results || [] });
  }
  if (request.method === "POST" && url.pathname === "/v1/memory") {
    const body = await readJson(request);
    const key = requiredText(body.key, "memory_key", 80).toLowerCase();
    const value = requiredText(body.value, "memory_value", 4000);
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) throw new ControlPlaneError(400, "invalid_memory_key");
    if (looksLikeSecret(value)) throw new ControlPlaneError(400, "memory_looks_like_credential");
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO agent_memory (id,owner_id,memory_key,memory_value,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?) " +
      "ON CONFLICT(owner_id,memory_key) DO UPDATE SET memory_value=excluded.memory_value,source=excluded.source,updated_at=excluded.updated_at"
    ).bind(crypto.randomUUID(), owner, key, value, "dashboard", now, now).run();
    await enqueueMem0Memory(env.DB, owner, key, value, now, "dashboard:" + crypto.randomUUID());
    if (typeof env.EVENTS?.send === "function") {
      try { await env.EVENTS.send({ type: "memory.sync", ownerId: owner, queuedAt: now }); } catch { /* The scheduled outbox retry remains authoritative. */ }
    }
    return json({ saved: true, key, updated_at: now, mem0_sync: "queued" }, 201);
  }
  if (request.method === "DELETE" && parts.length === 3 && parts[0] === "v1" && parts[1] === "memory") {
    const memory = await env.DB.prepare("SELECT memory_key FROM agent_memory WHERE id=? AND owner_id=?").bind(parts[2], owner).first();
    if (!memory) throw new ControlPlaneError(404, "memory_not_found");
    const result = await forgetMem0Memory(env.DB, env, owner, memory.memory_key);
    if (!result.deleted) throw new ControlPlaneError(409, result.reason || "memory_delete_not_confirmed");
    return json({ deleted: result.deleted, source: result.source || "d1" });
  }
  throw new ControlPlaneError(404, "not_found");
}
export async function handleControlPlaneRequest(request, env) {
  try { return await handleApi(request, env); }
  catch (error) {
    if (error instanceof ControlPlaneError) return json({ error: error.code }, error.status);
    console.warn(JSON.stringify({ event: "control_plane_request_failed", error_type: error instanceof Error ? error.name : "Error" }));
    return json({ error: "internal_error" }, 500);
  }
}
export function renderControlPlaneDashboard() {
  const random = new Uint8Array(18);
  crypto.getRandomValues(random);
  const nonce = btoa(String.fromCharCode(...random));
  const html = DASHBOARD_HTML.replaceAll("__NONCE__", nonce);
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
const DASHBOARD_HTML = [
'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="theme-color" content="#111512"><title>CloudPilot — Owner workspace</title>',
"<style nonce=\"__NONCE__\">\n:root{color-scheme:light;--canvas:#f5f7f3;--surface:#fff;--surface-soft:#f9fbf8;--ink:#171d19;--muted:#78817a;--line:#e6ece5;--sidebar:#111512;--sidebar-soft:#202720;--mint:#b8e6c7;--mint-strong:#8fd3a7;--mint-deep:#24583c;--mint-wash:#eff8f1;--ok:#278251;--warn:#a46b2c;--bad:#b84b43;--radius:16px;--shadow:0 5px 20px rgba(28,42,31,.045);--sidebar-width:78px}\n*{box-sizing:border-box}\nhtml,body{margin:0;min-height:100%;background:var(--canvas);color:var(--ink)}\nbody{font:14px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",sans-serif;-webkit-font-smoothing:antialiased}\n[hidden]{display:none!important}\nbutton,input,textarea{font:inherit}\nbutton{cursor:pointer}\nbutton:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--mint-deep);outline-offset:3px}\n.app-shell{min-height:100vh}\n.sidebar{position:fixed;inset:0 auto 0 0;width:var(--sidebar-width);z-index:20;display:flex;flex-direction:column;align-items:center;gap:18px;padding:19px 11px;background:var(--sidebar);color:#fff}\n.sidebar-brand{width:43px;height:43px;display:grid;place-items:center;border-radius:14px;background:var(--mint);color:#142018;text-decoration:none;font-weight:800;font-size:14px;letter-spacing:-.06em;box-shadow:0 5px 18px rgba(143,211,167,.16)}\n.sidebar-divider{width:32px;height:1px;background:rgba(255,255,255,.12);margin:0 0 1px}\n.tabs{width:100%;display:flex;flex-direction:column;align-items:center;gap:8px}\n.tabs button{position:relative;width:49px;height:49px;display:grid;place-items:center;border:0;border-radius:14px;background:transparent;color:#9aa59c;padding:0;box-shadow:none;transition:background .16s ease,color .16s ease,transform .16s ease}\n.tabs button:hover{background:var(--sidebar-soft);color:#fff}\n.tabs button[aria-current=true]{background:var(--sidebar-soft);color:var(--mint)}\n.nav-glyph{display:grid;place-items:center;width:22px;height:22px}\n.nav-glyph svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}\n.tabs button:after{content:attr(data-label);position:absolute;left:59px;top:50%;transform:translateY(-50%) translateX(-4px);padding:7px 10px;border:1px solid #303832;border-radius:8px;background:#202720;color:#fff;font-size:11px;white-space:nowrap;opacity:0;pointer-events:none;transition:opacity .14s ease,transform .14s ease;box-shadow:0 8px 22px rgba(0,0,0,.16)}\n.tabs button:hover:after,.tabs button:focus-visible:after{opacity:1;transform:translateY(-50%) translateX(0)}\n.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}\n.sidebar-bottom{margin-top:auto;display:grid;justify-items:center;gap:7px;color:#839087;font-size:9px;letter-spacing:.08em;text-transform:uppercase}\n.sidebar-live{width:8px;height:8px;border-radius:50%;background:var(--mint-strong);box-shadow:0 0 0 4px rgba(143,211,167,.12)}\n.workspace{min-height:100vh;margin-left:var(--sidebar-width)}\n.topbar{height:78px;display:flex;align-items:center;gap:12px;padding:0 clamp(20px,3.1vw,48px);position:sticky;top:0;z-index:10;background:rgba(245,247,243,.94);backdrop-filter:blur(14px)}\n.workspace-identity{display:flex;align-items:center;gap:11px}\n.workspace-mark{width:34px;height:34px;border-radius:11px;display:grid;place-items:center;background:#e6f4e9;color:var(--mint-deep);font-size:11px;font-weight:800;letter-spacing:-.05em}\n.workspace-identity strong{display:block;font-size:13px;font-weight:700;letter-spacing:-.025em}\n.workspace-identity small{display:block;margin-top:2px;color:var(--muted);font-size:9px;letter-spacing:.11em;text-transform:uppercase}\n.topbar-spacer{flex:1}\n.connection-pill{display:inline-flex;align-items:center;gap:7px;padding:7px 10px;border:1px solid var(--line);border-radius:999px;background:rgba(255,255,255,.75);color:var(--muted);font-size:10px}\n.connection-pill:before{content:\"\";width:6px;height:6px;border-radius:50%;background:#b5bdb7}\n#connection:not(:empty){text-transform:capitalize}\n.topbar button{display:inline-flex;align-items:center;gap:7px;padding:8px 11px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);font-size:11px;font-weight:600;box-shadow:none}\n.topbar button:hover{border-color:#b9d8c0;background:#fbfefb}\n.topbar button.danger{color:#9a514a}\nmain#app{width:min(100%,1600px);margin:0 auto;padding:24px clamp(20px,3.1vw,48px) 54px}\n.signin{min-height:calc(100vh - 78px);display:grid;place-items:center;padding:28px}\n.signin-card{width:min(100%,430px);padding:31px;border:1px solid var(--line);border-radius:22px;background:#fff;box-shadow:0 20px 60px rgba(28,42,31,.07)}\n.signin-mark{width:45px;height:45px;margin-bottom:20px;border-radius:15px;display:grid;place-items:center;background:var(--mint);color:#142018;font-weight:800}\n.eyebrow,.section-kicker{font-size:9px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}\n.signin-card h1{margin:8px 0;font-size:26px;letter-spacing:-.055em;line-height:1.2}\n.signin-card p{font-size:12px;color:var(--muted);margin:0 0 20px}\n.signin-card .primary{background:#18221b;color:#fff;border:1px solid #18221b;border-radius:10px;padding:11px 15px;font-size:12px;font-weight:650}\n.signin-card .primary:hover{background:#2b4935}\n#loginError{min-height:18px;margin:12px 0 0;color:var(--bad);font-size:11px}\n.notice{margin-top:13px;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-soft);color:var(--muted);font-size:11px;overflow-wrap:anywhere}\n.notice.warn{background:#fff8ed;border-color:#f1dfbf;color:#805520}\n.notice.bad{background:#fff3f1;border-color:#efd0cb;color:var(--bad)}\n.overview-intro{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;margin:3px 0 21px}\n.overview-intro h1{margin:6px 0 5px;font-size:clamp(27px,3vw,36px);line-height:1.08;font-weight:620;letter-spacing:-.065em}\n.overview-intro p{margin:0;color:var(--muted);font-size:12px}\n.intro-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}\n.action-button{display:inline-flex;align-items:center;gap:8px;padding:9px 13px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);font-size:11px;font-weight:650;box-shadow:none}\n.action-button:hover{border-color:#b6d9c0;background:#fafffb}\n.action-button.primary{border-color:#18221b;background:#18221b;color:#fff}\n.action-button.primary:hover{background:#2a4934;border-color:#2a4934}\n.stat-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px}\n.stat-card{min-width:0;min-height:132px;padding:17px 18px;border:1px solid var(--line);border-radius:16px;background:#fff;box-shadow:var(--shadow);display:flex;flex-direction:column;justify-content:space-between}\n.stat-card.featured{background:linear-gradient(140deg,#f4fbf5 0%,#eaf7ed 100%);border-color:#dfefe2}\n.stat-top{display:flex;align-items:center;justify-content:space-between;gap:8px}\n.stat-label{font-size:10px;font-weight:650;color:var(--muted);letter-spacing:.06em}\n.stat-icon{width:29px;height:29px;display:grid;place-items:center;border-radius:10px;background:#f0f4f0;color:#58655a;font-size:13px}\n.featured .stat-icon{background:#d9efdf;color:var(--mint-deep)}\n.stat-value{margin:8px 0 3px;font-size:32px;line-height:1;font-weight:650;letter-spacing:-.065em;font-variant-numeric:tabular-nums}\n.stat-foot{display:flex;align-items:center;gap:6px;color:var(--muted);font-size:10px;line-height:1.35}\n.trend-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border-radius:999px;background:#edf7ef;color:#3f8054;font-size:9px;font-weight:700;white-space:nowrap}\n.trend-chip.neutral{background:#f0f2ef;color:#707970}\n.trend-chip.attention{background:#fff5e7;color:#93611f}\n.trend-chip.critical{background:#fff0ed;color:#a74c41}\n.overview-grid{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(290px,.9fr);gap:14px;align-items:start;margin-top:15px}\n.overview-main,.overview-rail{display:grid;gap:14px;min-width:0}\n.panel{min-width:0;margin:0;padding:19px 20px;border:1px solid var(--line);border-radius:16px;background:#fff;box-shadow:var(--shadow)}\n.panel h2{margin:0;color:var(--ink);font-size:13px;font-weight:650;letter-spacing:-.025em;text-transform:none}.panel-heading h2{margin-top:4px}\n.panel-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin-bottom:13px}\n.panel-heading p{margin:4px 0 0;color:var(--muted);font-size:10px}\n.panel-chip{padding:5px 8px;border:1px solid var(--line);border-radius:999px;color:var(--muted);font-size:9px;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}\n.chart-summary{display:flex;align-items:baseline;gap:8px;margin:0 0 5px}\n.chart-summary strong{font-size:25px;line-height:1;font-weight:650;letter-spacing:-.055em}\n.chart-summary span{font-size:10px;color:var(--muted)}\n.runey-chart{width:100%;height:204px;display:block;overflow:visible}\n.chart-gridline{stroke:#edf1ec;stroke-width:1}\n.chart-area{fill:url(#taskVolumeFill)}\n.chart-line{fill:none;stroke:#5eaa79;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}\n.chart-point{fill:#fff;stroke:#4a9967;stroke-width:2.5}\n.chart-labels{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;margin-top:2px;color:var(--muted);font-size:9px;text-align:center}\n.chart-empty{padding:36px 12px;text-align:center;border:1px dashed var(--line);border-radius:12px;color:var(--muted);font-size:11px;background:var(--surface-soft)}\n.dashboard-list{display:grid}\n.dashboard-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:12px 0;border-bottom:1px solid #edf1ec}\n.dashboard-row:first-child{padding-top:2px}\n.dashboard-row:last-child{padding-bottom:2px;border-bottom:0}\n.dashboard-row-main{min-width:0}\n.dashboard-row-title{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:650}\n.dashboard-row-meta{display:block;margin-top:4px;color:var(--muted);font-size:9px}\n.dashboard-row-side{display:flex;flex-direction:column;align-items:flex-end;gap:5px;flex-shrink:0}\n.text-link{border:0;background:transparent;padding:2px 0;color:var(--mint-deep);font-size:10px;font-weight:650;box-shadow:none}\n.text-link:hover{text-decoration:underline}\n.tag{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border:1px solid #e8ede7;border-radius:999px;background:#f7f9f6;color:#68746a;font-size:9px;font-weight:650;letter-spacing:.045em;text-transform:uppercase;white-space:nowrap}\n.tag.ok{border-color:#d8ecdd;background:#eff8f1;color:#31734a}\n.tag.bad{border-color:#f0d4cf;background:#fff3f1;color:#a4473f}\n.tag.warn{border-color:#f0dfc4;background:#fff8ec;color:#956324}\n.muted{color:var(--muted);font-size:10px}\n.activity-feed{display:grid}\n.activity-entry{position:relative;display:grid;grid-template-columns:13px minmax(0,1fr);gap:9px;padding:3px 0 14px}\n.activity-entry:last-child{padding-bottom:2px}\n.activity-marker{position:relative;display:flex;justify-content:center}\n.activity-marker:before{content:\"\";position:absolute;top:8px;bottom:-16px;width:1px;background:#e7eee7}\n.activity-entry:last-child .activity-marker:before{display:none}\n.activity-marker:after{content:\"\";position:relative;z-index:1;width:8px;height:8px;margin-top:5px;border:2px solid #8bc99e;border-radius:50%;background:#fff}\n.activity-content{min-width:0}\n.activity-title{font-size:10px;font-weight:700;line-height:1.4}\n.activity-detail{margin-top:3px;color:#68746a;font-size:10px;line-height:1.45;overflow-wrap:anywhere}\n.activity-meta{margin-top:4px;color:#969e96;font-size:9px;line-height:1.4}\n.runtime-list{display:grid;gap:12px}\n.runtime-line{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:10px}\n.runtime-line>span:first-child{color:var(--muted)}\n.runtime-value{max-width:58%;color:var(--ink);font-size:10px;font-weight:650;text-align:right;overflow-wrap:anywhere}\n.runtime-note{margin:13px 0 0;padding-top:11px;border-top:1px solid #edf1ec;color:var(--muted);font-size:9px;line-height:1.5}\n.shortcut-grid{display:grid;gap:6px}\n.shortcut-grid button{width:100%;display:flex;align-items:center;justify-content:space-between;padding:10px 11px;border:1px solid transparent;border-radius:10px;background:#f8faf7;color:var(--ink);font-size:10px;font-weight:600;text-align:left;box-shadow:none}\n.shortcut-grid button:hover{border-color:#d6eadb;background:#f2faf4}\n.shortcut-grid button span:last-child{color:#7b9b83;font-size:14px}\n.dashboard-empty{padding:17px 13px;border:1px dashed #dfe8df;border-radius:12px;background:#fafcf9;color:var(--muted);font-size:10px;line-height:1.55}\n.dashboard-empty strong{display:block;margin-bottom:4px;color:var(--ink);font-size:11px}\n.grid{display:grid;gap:13px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}\n.list{display:grid;gap:9px}\n.item{padding:13px;border:1px solid var(--line);border-radius:12px;background:#fff}\n.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}\n.between{justify-content:space-between}\n.field{margin:11px 0}\n.field label{display:block;margin-bottom:6px;color:var(--muted);font-size:9px;font-weight:650;letter-spacing:.07em;text-transform:uppercase}\ninput,textarea{width:100%;padding:10px 11px;border:1px solid var(--line);border-radius:9px;background:#fbfcfa;color:var(--ink);font-size:11px}\ntextarea{min-height:90px;resize:vertical}\nbutton{cursor:pointer}\n.panel>h2{margin-bottom:13px}\ntable{width:100%;border-collapse:collapse;font-size:10px}\nth,td{padding:11px 9px;border-bottom:1px solid #edf1ec;text-align:left;vertical-align:top}\nth{color:var(--muted);font-size:9px;font-weight:700;letter-spacing:.07em;text-transform:uppercase}\ntr:last-child td{border-bottom:0}\n.panel:has(table){overflow-x:auto}\n.mono{font:10px ui-monospace,\"Cascadia Mono\",Consolas,monospace;word-break:break-all;color:var(--muted)}\n.empty{padding:22px;text-align:center;color:var(--muted);font-size:11px}\n.page-head{display:flex;align-items:flex-end;justify-content:space-between;gap:15px;margin:4px 0 18px}\n.page-head h1{margin:5px 0 3px;font-size:26px;letter-spacing:-.055em}\n.page-head p{margin:0;color:var(--muted);font-size:11px}\n.primary{border:1px solid #18221b;border-radius:9px;background:#18221b;color:#fff;padding:9px 13px;font-size:11px;font-weight:650}\n.primary:hover{background:#2b4935}\n.danger{color:var(--bad)}\n@media(max-width:1100px){.overview-grid{grid-template-columns:minmax(0,1.3fr) minmax(260px,.9fr)}.stat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}\n@media(max-width:820px){.overview-grid{grid-template-columns:minmax(0,1fr)}.overview-rail{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}.overview-rail>.panel:last-child{grid-column:1/-1}}\n@media(max-width:620px){.sidebar{inset:auto 0 0 0;width:auto;height:68px;flex-direction:row;justify-content:center;padding:7px 10px;gap:9px;border-top:1px solid #273029}.sidebar-brand,.sidebar-divider,.sidebar-bottom{display:none}.tabs{width:auto;flex-direction:row;justify-content:center;gap:7px}.tabs button{width:48px;height:48px}.tabs button:after{display:none}.workspace{margin-left:0;padding-bottom:68px}.topbar{height:66px;padding:0 14px}.workspace-mark{width:31px;height:31px}.workspace-identity small{font-size:8px}.topbar button{padding:8px 9px}.topbar button span.button-label{display:none}.connection-pill{font-size:9px;padding:6px 8px}main#app{padding:18px 13px 34px}.overview-intro{align-items:flex-start;flex-direction:column;margin:2px 0 16px}.overview-intro h1{font-size:29px}.intro-actions{width:100%}.intro-actions .action-button{flex:1;justify-content:center}.stat-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.stat-card{min-height:119px;padding:13px;border-radius:13px}.stat-value{font-size:28px}.overview-grid{gap:9px;margin-top:10px}.overview-main,.overview-rail{gap:9px}.panel{padding:15px 14px;border-radius:13px}.runey-chart{height:170px}.overview-rail{grid-template-columns:1fr}.overview-rail>.panel:last-child{grid-column:auto}.page-head{align-items:flex-start;flex-direction:column}.page-head h1{font-size:23px}.grid{grid-template-columns:1fr}.signin{min-height:calc(100vh - 134px);padding:18px 14px}.signin-card{padding:24px 20px}}\n@media(max-width:360px){.stat-grid{grid-template-columns:1fr 1fr}.stat-value{font-size:25px}.topbar{gap:7px}.workspace-identity{gap:7px}.workspace-identity strong{font-size:12px}.topbar button{font-size:10px}}\n@media(prefers-reduced-motion:reduce){*,*:before,*:after{scroll-behavior:auto!important;transition:none!important;animation:none!important}}\n</style></head>",
'<body><div class="app-shell"><aside class="sidebar" aria-label="Workspace navigation"><a class="sidebar-brand" href="/dashboard" aria-label="CloudPilot home">CP</a><div class="sidebar-divider"></div><nav class="tabs" id="tabs" aria-label="CloudPilot sections" hidden><button type="button" data-tab="overview" data-label="Overview" title="Overview" aria-label="Overview" aria-current="true"><span class="nav-glyph" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg></span><span class="sr-only">Overview</span></button><button type="button" data-tab="tasks" data-label="Tasks" title="Tasks" aria-label="Tasks"><span class="nav-glyph" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5h12M8 12h12M8 19h12"/><path d="m3.5 5 1.3 1.3L7 4M3.5 12l1.3 1.3L7 11M3.5 19l1.3 1.3L7 18"/></svg></span><span class="sr-only">Tasks</span></button><button type="button" data-tab="approvals" data-label="Approvals" title="Approvals" aria-label="Approvals"><span class="nav-glyph" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3.5 20 7v5.1c0 4.5-3.1 7.5-8 8.9-4.9-1.4-8-4.4-8-8.9V7z"/><path d="m8.2 12.1 2.5 2.5 5.2-5.2"/></svg></span><span class="sr-only">Approvals</span></button><button type="button" data-tab="memory" data-label="Memory" title="Memory" aria-label="Memory"><span class="nav-glyph" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 4.5h10a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3z"/><path d="M5 4.5v12a3 3 0 0 0 3 3M9 8h6M9 12h6"/></svg></span><span class="sr-only">Memory</span></button><button type="button" data-tab="providers" data-label="Providers & API keys" title="Providers & API keys" aria-label="Providers & API keys"><span class="nav-glyph" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="8" cy="10" r="4"/><path d="m11 13 8.5 8.5M15 17l2-2M18 20l2-2"/></svg></span><span class="sr-only">Providers &amp; API keys</span></button></nav><div class="sidebar-bottom"><span class="sidebar-live"></span><span>Private</span></div></aside><div class="workspace">',
'<header class="topbar"><div class="workspace-identity"><span class="workspace-mark">CP</span><div><strong>CloudPilot</strong><small>Cloudflare D1 control plane</small></div></div><div class="topbar-spacer"></div><span class="connection-pill" id="connection">Locked</span><button id="refresh" type="button" aria-label="Refresh dashboard">↻ <span class="button-label">Refresh</span></button><button id="lock" class="danger" type="button">Lock</button></header>',
'<section id="signin" class="signin"><div class="signin-card"><span class="signin-mark">CP</span><div class="eyebrow">PRIVATE OWNER WORKSPACE</div><h1>Unlock CloudPilot</h1><p>Sign in through your private CloudPilot Telegram bot. No API token or separate approval token is stored in this browser.</p><button id="startLogin" class="primary" type="button">Sign in with Telegram</button><div id="loginProgress" class="notice" role="status" aria-live="polite" hidden></div><p id="loginError" role="status"></p></div></section>',
'<main id="app" hidden></main></div></div>',
'<script nonce="__NONCE__">(function(){"use strict";var state={authenticated:false,checking:false,challengeId:"",code:"",pollTimer:null,tab:"overview"};var signin=document.getElementById("signin"),app=document.getElementById("app"),tabs=document.getElementById("tabs"),connection=document.getElementById("connection");',
'function esc(v){return String(v==null?"":v).replace(/[&<>"\\x27]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\x22":"&quot;","\\x27":"&#39;"}[c];});}function tone(v){var s=String(v||"unknown");return /ready|succeeded|approved|connected|enabled/i.test(s)?"ok":/failed|blocked|disabled|rejected|expired|false/i.test(s)?"bad":"warn";}function tag(v){return \'<span class="tag \'+tone(v)+\'">\'+esc(v||"unknown")+\'</span>\';}function when(v){if(!v)return "—";var d=new Date(v);return isNaN(d.getTime())?esc(v):esc(d.toLocaleString());}function empty(v){return \'<div class="empty">\'+esc(v)+\'</div>\';}function panel(title,body){return \'<section class="panel"><h2>\'+esc(title)+\'</h2>\'+body+\'</section>\';}',
'function api(path,options){options=options||{};var headers=Object.assign({"accept":"application/json"},options.headers||{});if(options.body!==undefined)headers["content-type"]="application/json";return fetch(path,{method:options.method||"GET",headers:headers,body:options.body,credentials:"same-origin",cache:"no-store",redirect:"error"}).then(function(r){return r.json().catch(function(){return {};}).then(function(data){if(!r.ok)throw new Error(data.error||("HTTP "+r.status));return data;});});}',
"function overview(d) {\n  var c = d.counts || {}, r = d.readiness || {}, a = r.autonomy || {}, i = r.inference || {};\n  var pending = Number(c.pending_task_approvals || 0) + Number(c.pending_step_approvals || 0);\n  var taskCount = Number(c.tasks_last_7d || 0);\n  var delta = taskCount - Number(c.tasks_previous_7d || 0);\n  var trend = delta > 0 ? \"+\" + delta + \" vs previous 7 days\" : delta < 0 ? delta + \" vs previous 7 days\" : \"No change vs previous 7 days\";\n  var trendClass = delta === 0 ? \"neutral\" : \"\";\n  var days = Array.isArray(d.activity_by_day) ? d.activity_by_day : [];\n  var maximum = 1;\n  days.forEach(function(day) { maximum = Math.max(maximum, Number(day.count || 0)); });\n  var points = days.map(function(day, index) {\n    var x = days.length > 1 ? 34 + index * (652 / (days.length - 1)) : 360;\n    var y = 157 - (Number(day.count || 0) / maximum) * 112;\n    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), count: Number(day.count || 0) };\n  });\n  var chartSvg = \"\";\n  var chartLabels = days.map(function(day) { return '<span>' + esc(day.label) + '</span>'; }).join(\"\");\n  if (points.length) {\n    var linePath = points.map(function(point, index) { return (index ? \"L \" : \"M \") + point.x + \" \" + point.y; }).join(\" \");\n    var areaPath = \"M \" + points[0].x + \" 157 \" + points.map(function(point) { return \"L \" + point.x + \" \" + point.y; }).join(\" \") + \" L \" + points[points.length - 1].x + \" 157 Z\";\n    var pointMarkup = points.map(function(point) {\n      return '<circle class=\"chart-point\" cx=\"' + point.x + '\" cy=\"' + point.y + '\" r=\"4\"><title>' + esc(point.count) + ' tasks</title></circle>';\n    }).join(\"\");\n    chartSvg = '<svg class=\"runey-chart\" viewBox=\"0 0 720 190\" role=\"img\" aria-label=\"Tasks created over the last seven days\">' +\n      '<defs><linearGradient id=\"taskVolumeFill\" x1=\"0\" x2=\"0\" y1=\"0\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#a5dcb4\" stop-opacity=\".52\"/><stop offset=\"100%\" stop-color=\"#a5dcb4\" stop-opacity=\".02\"/></linearGradient></defs>' +\n      '<path class=\"chart-gridline\" d=\"M 24 45 H 696 M 24 101 H 696 M 24 157 H 696\"/>' +\n      '<path class=\"chart-area\" d=\"' + areaPath + '\"/><path class=\"chart-line\" d=\"' + linePath + '\"/>' + pointMarkup + '</svg>';\n  }\n  var taskRows = Array.isArray(d.recent_tasks) ? d.recent_tasks : [];\n  var taskList = taskRows.length ? '<div class=\"dashboard-list\">' + taskRows.map(function(task) {\n    return '<div class=\"dashboard-row\"><div class=\"dashboard-row-main\"><span class=\"dashboard-row-title\">' + esc(task.description) + '</span><span class=\"dashboard-row-meta\">' + esc(task.id) + ' · Updated ' + when(task.updated_at) + '</span></div><div class=\"dashboard-row-side\">' + tag(task.status) + '<span class=\"muted\">' + esc(task.run_state || \"No run\") + '</span></div></div>';\n  }).join(\"\") + '</div>' : '<div class=\"dashboard-empty\"><strong>No tasks yet</strong>Send a task to your private CloudPilot Telegram bot. New work will appear here with its persisted status and history.</div>';\n  var activityRows = Array.isArray(d.recent_activity) ? d.recent_activity : [];\n  var activityList = activityRows.length ? '<div class=\"activity-feed\">' + activityRows.map(function(item) {\n    return '<div class=\"activity-entry\"><span class=\"activity-marker\"></span><div class=\"activity-content\"><div class=\"activity-title\">' + esc(item.event_type) + '</div><div class=\"activity-detail\">' + esc(item.detail) + '</div><div class=\"activity-meta\">' + esc(item.task_description) + ' · ' + when(item.created_at) + '</div></div></div>';\n  }).join(\"\") + '</div>' : '<div class=\"dashboard-empty\"><strong>Nothing to report yet</strong>Task and orchestration events will appear here as CloudPilot processes work.</div>';\n  var edgeBadge = r.edge_ready === true ? '<span class=\"tag ok\">Ready</span>' : '<span class=\"tag warn\">Not ready</span>';\n  var planningBadge = a.planning_enabled === true ? '<span class=\"tag ok\">Enabled</span>' : '<span class=\"tag warn\">Disabled</span>';\n  var executionBadge = a.execution_enabled === true ? '<span class=\"tag ok\">Enabled</span>' : '<span class=\"tag warn\">Disabled</span>';\n  var inferenceProvider = i.provider || \"Unconfigured\";\n  var inferenceStatus = i.status || \"Unknown\";\n  var deadLetters = Number(c.dead_letter_jobs || 0);\n  var activeJobs = Number(c.active_jobs || 0);\n  var greetingHour = new Date().getHours();\n  var greeting = greetingHour < 12 ? \"Good morning.\" : greetingHour < 18 ? \"Good afternoon.\" : \"Good evening.\";\n  var dateLabel = new Date().toLocaleDateString(undefined, { weekday: \"long\", month: \"long\", day: \"numeric\" });\n  var taskTrend = trendClass ? '<span class=\"trend-chip neutral\">' + esc(trend) + '</span>' : '<span class=\"trend-chip\">' + esc(trend) + '</span>';\n  return '<section class=\"overview-intro\"><div><div class=\"eyebrow\">YOUR WORKSPACE · ' + esc(dateLabel) + '</div><h1>' + esc(greeting) + '</h1><p>Your agents, task flow and runtime health — together in one view.</p></div><div class=\"intro-actions\"><button type=\"button\" class=\"action-button\" data-go-tab=\"providers\">Manage providers <span aria-hidden=\"true\">↗</span></button><button type=\"button\" class=\"action-button primary\" data-go-tab=\"approvals\">Review approvals <span aria-hidden=\"true\">→</span></button></div></section>' +\n  '<section class=\"stat-grid\" aria-label=\"CloudPilot activity summary\">' +\n  '<article class=\"stat-card featured\"><div class=\"stat-top\"><span class=\"stat-label\">New tasks · 7 days</span><span class=\"stat-icon\" aria-hidden=\"true\">↗</span></div><div><div class=\"stat-value\">' + esc(taskCount) + '</div><div class=\"stat-foot\">' + taskTrend + '</div></div></article>' +\n  '<article class=\"stat-card\"><div class=\"stat-top\"><span class=\"stat-label\">Active jobs</span><span class=\"stat-icon\" aria-hidden=\"true\">◷</span></div><div><div class=\"stat-value\">' + esc(activeJobs) + '</div><div class=\"stat-foot\">Queued, retrying, leased or blocked</div></div></article>' +\n  '<article class=\"stat-card\"><div class=\"stat-top\"><span class=\"stat-label\">Pending approvals</span><span class=\"stat-icon\" aria-hidden=\"true\">◇</span></div><div><div class=\"stat-value\">' + esc(pending) + '</div><div class=\"stat-foot\">' + (pending ? '<span class=\"trend-chip attention\">Owner review needed</span>' : 'No decisions waiting on you') + '</div></div></article>' +\n  '<article class=\"stat-card\"><div class=\"stat-top\"><span class=\"stat-label\">Dead-letter jobs</span><span class=\"stat-icon\" aria-hidden=\"true\">!</span></div><div><div class=\"stat-value\">' + esc(deadLetters) + '</div><div class=\"stat-foot\">' + (deadLetters ? '<span class=\"trend-chip critical\">Needs investigation</span>' : 'No failed jobs in the dead-letter queue') + '</div></div></article>' +\n  '</section>' +\n  '<div class=\"overview-grid\"><div class=\"overview-main\">' +\n  '<section class=\"panel chart-panel\"><div class=\"panel-heading\"><div><div class=\"section-kicker\">TASK ACTIVITY</div><h2 style=\"margin-top:4px\">Task volume</h2><p>Tasks created in your owner-scoped D1 ledger</p></div><span class=\"panel-chip\">Last 7 days</span></div><div class=\"chart-summary\"><strong>' + esc(taskCount) + '</strong><span>tasks total</span></div>' + (chartSvg ? chartSvg + '<div class=\"chart-labels\">' + chartLabels + '</div>' : '<div class=\"chart-empty\">Daily task history is unavailable.</div>') + '</section>' +\n  '<section class=\"panel\"><div class=\"panel-heading\"><div><div class=\"section-kicker\">WORK IN MOTION</div><h2 style=\"margin-top:4px\">Recent tasks</h2><p>Latest owner tasks and persisted run states</p></div><button type=\"button\" class=\"text-link\" data-go-tab=\"tasks\">Open task ledger →</button></div>' + taskList + '</section>' +\n  '</div><aside class=\"overview-rail\">' +\n  '<section class=\"panel\"><div class=\"panel-heading\"><div><div class=\"section-kicker\">LIVE SIGNALS</div><h2 style=\"margin-top:4px\">Recent activity</h2></div><span class=\"panel-chip\">D1 events</span></div>' + activityList + '</section>' +\n  '<section class=\"panel\"><div class=\"panel-heading\"><div><div class=\"section-kicker\">INFRASTRUCTURE</div><h2 style=\"margin-top:4px\">Runtime health</h2></div></div><div class=\"runtime-list\"><div class=\"runtime-line\"><span>Cloudflare Edge</span>' + edgeBadge + '</div><div class=\"runtime-line\"><span>Planner</span><strong class=\"runtime-value\">' + esc(r.planner || \"Unknown\") + '</strong></div><div class=\"runtime-line\"><span>Model provider</span><strong class=\"runtime-value\">' + esc(inferenceProvider) + '</strong></div><div class=\"runtime-line\"><span>Inference</span>' + tag(inferenceStatus) + '</div><div class=\"runtime-line\"><span>Model planning</span>' + planningBadge + '</div><div class=\"runtime-line\"><span>Agent execution</span>' + executionBadge + '</div><div class=\"runtime-line\"><span>Owner memories</span><strong class=\"runtime-value\">' + esc(c.memories || 0) + '</strong></div></div><p class=\"runtime-note\">Runtime switches and provider selection are shown as status only. This page does not change execution policy.</p></section>' +\n  '<section class=\"panel\"><div class=\"panel-heading\"><div><div class=\"section-kicker\">SHORTCUTS</div><h2 style=\"margin-top:4px\">Quick access</h2></div></div><div class=\"shortcut-grid\"><button type=\"button\" data-go-tab=\"tasks\"><span>Task ledger</span><span>→</span></button><button type=\"button\" data-go-tab=\"approvals\"><span>Owner approvals</span><span>→</span></button><button type=\"button\" data-go-tab=\"providers\"><span>Providers &amp; API keys</span><span>→</span></button><button type=\"button\" data-go-tab=\"memory\"><span>Owner memory</span><span>→</span></button></div></section>' +\n  '</aside></div>';\n}",
'function tasks(d){var rows=d.tasks||[];if(!rows.length)return panel("Tasks",empty("No tasks are stored for this owner."));return panel("D1 task ledger",\'<table><thead><tr><th>Task</th><th>Status</th><th>Run</th><th>Steps</th><th>Updated</th><th></th></tr></thead><tbody>\'+rows.map(function(t){return \'<tr><td><strong>\'+esc(t.description)+\'</strong><div class="mono">\'+esc(t.id)+\'</div></td><td>\'+tag(t.status)+\'</td><td>\'+tag(t.run_state||"not started")+\'</td><td>\'+esc(t.step_count||0)+\'</td><td>\'+when(t.updated_at)+\'</td><td><button data-events="\'+esc(t.id)+\'" type="button">Events</button></td></tr>\';}).join("")+\'</tbody></table><div id="taskEvents"></div>\');}',
'function approvals(d){var tasks=d.tasks||[],steps=d.steps||[],html=\'<div class="grid"><section class="panel"><h2>Task approvals</h2>\';if(!tasks.length)html+=empty("No pending task approvals.");else html+=\'<div class="list">\'+tasks.map(function(a){return \'<article class="item"><strong>\'+esc(a.description)+\'</strong><div class="mono">\'+esc(a.id)+\'</div><p class="muted">Expires \'+when(a.expires_at)+\'</p><div class="field"><label>Decision reason</label><input data-reason="\'+esc(a.id)+\'" placeholder="Reason for this decision"></div><div class="row"><button class="primary" data-decision="approved" data-id="\'+esc(a.id)+\'">Approve</button><button class="danger" data-decision="rejected" data-id="\'+esc(a.id)+\'">Reject</button></div></article>\';}).join("")+\'</div>\';html+=\'</section><section class="panel"><h2>Exact step approvals</h2>\';if(!steps.length)html+=empty("No pending per-step approvals.");else html+=\'<div class="list">\'+steps.map(function(a){return \'<article class="item"><strong>\'+esc(a.tool)+\' · \'+esc(a.agent)+\'</strong><p class="muted">\'+esc(a.description)+\'</p><div class="mono">Approval \'+esc(a.id)+\'<br>SHA-256 \'+esc(a.action_hash)+\'</div><div class="field"><label>Action hash prefix</label><input data-hash="\'+esc(a.id)+\'" value="\'+esc(String(a.action_hash||"").slice(0,16))+\'"></div><div class="field"><label>Decision reason</label><input data-reason="\'+esc(a.id)+\'"></div><div class="row"><button class="primary" data-step="approved" data-id="\'+esc(a.id)+\'">Approve exact action</button><button class="danger" data-step="rejected" data-id="\'+esc(a.id)+\'">Reject</button></div></article>\';}).join("")+\'</div>\';return html+\'</section></div><p class="muted">Approvals preserve the current D1 action-hash, runtime, provider, entitlement, and evaluator gates.</p>\';}',
'function memory(d){var rows=d.memories||[];return panel("Add or update owner memory",\'<div class="field"><label>Memory key</label><input id="memoryKey" maxlength="80" placeholder="project.architecture"></div><div class="field"><label>Memory value</label><textarea id="memoryValue" maxlength="4000"></textarea></div><button id="saveMemory" class="primary" type="button">Save to D1</button>\')+panel("Owner memory",rows.length?\'<div class="list">\'+rows.map(function(m){return \'<article class="item"><div class="row between"><strong>\'+esc(m.memory_key)+\'</strong><button class="danger" data-delete-memory="\'+esc(m.id)+\'">Delete</button></div><p>\'+esc(m.memory_value)+\'</p><div class="muted">Source: \'+esc(m.source)+\' · Updated \'+when(m.updated_at)+\'</div></article>\';}).join("")+\'</div>\':empty("No non-expired memory records."));}',
'function providers(d){var s=d.status||{},c=d.credentials||{},list=s.providers||[],map={};(c.providers||[]).forEach(function(x){map[x.provider]=x;});var html=panel("Active external inference",\'<div class="row between"><strong>\'+esc(s.active_provider||"unknown")+\'</strong>\'+tag(s.inference_status||"unknown")+\'</div><p class="muted">Edge \'+esc(s.edge_status||"unknown")+\' · Production eligible \'+(s.production_eligible?"yes":"no")+\'</p><p class="muted">Cloudflare hosts storage and execution only. Cloudflare-hosted models are not used.</p>\');html+=panel("Provider credentials",c.management_ready?\'<p class="muted">Keys are sent to the Worker and written as Worker Secrets. Values are never stored in D1, returned, or logged.</p>\':\'<div class="notice warn">Provider key management is not configured. The Worker needs CLOUDFLARE_WORKER_SECRETS_API_TOKEN as a secret.</div>\');if(!list.length)html+=panel("Provider catalog",empty("Provider catalog is unavailable."));else html+=panel("External provider catalog",\'<div class="list">\'+list.map(function(p){var id=p.id||p.provider,x=map[id],binding=p.credential_binding||(x&&x.binding);return \'<article class="item"><div class="row between"><strong>\'+esc(p.name||id)+\'</strong>\'+tag(p.adapter_status||p.status||"registered")+\'</div><div class="muted">\'+esc(p.protocol||"") + " · " + esc(p.endpoint||p.endpoint_mode||"external endpoint")+\'</div>\'+(binding?\'<p>Secret: \'+tag(x&&x.configured?"present · protected":"not configured")+\'</p>\':"")+(binding&&c.management_ready?\'<div class="field"><label>Set or replace API key</label><input type="password" autocomplete="new-password" data-provider-key="\'+esc(id)+\'"></div><button class="primary" data-save-provider="\'+esc(id)+\'">Save key to Worker Secret</button>\':"")+(p.production_restriction?\'<p class="muted">Restriction: \'+esc(p.production_restriction)+\'</p>\':"")+\'</article>\';}).join("")+\'</div>\');return html;}',
"function render(d) {\n  var pages = {\n    overview: [\"Overview\", \"Your CloudPilot organization at a glance.\", \"OWNER WORKSPACE\"],\n    tasks: [\"Tasks\", \"Persistent work ledger and execution history.\", \"WORK\"],\n    approvals: [\"Approvals\", \"Review proposed actions before they can execute.\", \"CONTROL\"],\n    memory: [\"Memory\", \"Owner-managed context stored in the existing D1 database.\", \"KNOWLEDGE\"],\n    providers: [\"Providers & API keys\", \"Configure external inference credentials without exposing secret values.\", \"INFERENCE\"]\n  };\n  var page = pages[state.tab] || pages.overview;\n  var body = state.tab === \"tasks\" ? tasks(d) : state.tab === \"approvals\" ? approvals(d) : state.tab === \"memory\" ? memory(d) : state.tab === \"providers\" ? providers(d) : overview(d);\n  app.innerHTML = '<div class=\"page-head\"><div><div class=\"eyebrow\">CLOUDPILOT / ' + esc(page[2]) + '</div><h1>' + esc(page[0]) + '</h1><p>' + esc(page[1]) + '</p></div><div class=\"page-meta\"><span class=\"tag ok\"><span class=\"status-dot\"></span>LIVE D1 CONTROL PLANE</span></div></div>' + body;\n  connection.innerHTML = '<span class=\"status-dot\"></span> D1 connected';\n}",
'function call(path,options){return api(path,options||{});}function showSignin(message){signin.hidden=false;tabs.hidden=true;app.hidden=true;connection.textContent="locked";if(message)document.getElementById("loginError").textContent=message;}function load(){if(!state.authenticated){if(state.checking)return;state.checking=true;api("/v1/auth/session").then(function(){state.authenticated=true;state.checking=false;load();}).catch(function(){state.checking=false;showSignin("");});return;}signin.hidden=true;tabs.hidden=false;app.hidden=false;app.innerHTML=\'<div class="panel">Loading from Cloudflare D1…</div>\';var req=state.tab==="overview"?api("/v1/overview"):state.tab==="tasks"?api("/v1/tasks?limit=100"):state.tab==="approvals"?api("/v1/approvals"):state.tab==="memory"?api("/v1/memory?limit=100"):Promise.all([api("/v1/providers"),api("/v1/providers/credentials")]).then(function(r){return{status:r[0],credentials:r[1]};});req.then(render).catch(function(e){if(e.message==="unauthorized"||e.message==="session_expired_or_invalid"){state.authenticated=false;showSignin("Your dashboard session expired. Sign in again.");return;}connection.textContent="request failed";app.innerHTML=\'<div class="notice bad">\'+esc(e.message)+\'</div>\';});}function pollLogin(){if(!state.challengeId||!state.code)return;api("/v1/auth/telegram/poll",{method:"POST",body:JSON.stringify({challenge_id:state.challengeId,code:state.code})}).then(function(d){if(d.status==="authenticated"){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;state.authenticated=true;state.challengeId="";state.code="";document.getElementById("loginProgress").hidden=true;load();}}).catch(function(e){if(/expired|not_found|already_used|invalid_dashboard_login_code/i.test(e.message)){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;state.challengeId="";state.code="";document.getElementById("loginError").textContent=e.message+" Start a new login.";document.getElementById("startLogin").disabled=false;}});}function startLogin(){var button=document.getElementById("startLogin"),progress=document.getElementById("loginProgress");button.disabled=true;document.getElementById("loginError").textContent="";api("/v1/auth/telegram/start",{method:"POST",body:JSON.stringify({})}).then(function(d){state.challengeId=d.challenge_id;state.code=d.code;progress.hidden=false;progress.textContent="Open your private CloudPilot Telegram chat and send the /dashboard_login command: "+d.command+". This code expires in five minutes. Keep this page open.";state.pollTimer=setInterval(pollLogin,2500);pollLogin();}).catch(function(e){button.disabled=false;document.getElementById("loginError").textContent=e.message;});}',

'document.getElementById("startLogin").addEventListener("click",startLogin);document.getElementById("refresh").addEventListener("click",load);document.getElementById("lock").addEventListener("click",function(){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;api("/v1/auth/logout",{method:"POST"}).catch(function(){}).then(function(){state.authenticated=false;state.challengeId="";state.code="";showSignin("Signed out.");});});',
'tabs.addEventListener("click",function(e){var b=e.target.closest("button[data-tab]");if(!b)return;state.tab=b.getAttribute("data-tab");Array.prototype.forEach.call(tabs.querySelectorAll("button"),function(x){x.setAttribute("aria-current",x===b?"true":"false");});load();});',
'app.addEventListener("click",function(e){var shortcut=e.target.closest("button[data-go-tab]");if(shortcut){var tab=shortcut.getAttribute("data-go-tab"),nav=tabs.querySelector("button[data-tab="+JSON.stringify(tab)+"]");if(nav){nav.click();return;}}var ev=e.target.closest("button[data-events]");if(ev){var id=ev.getAttribute("data-events"),target=document.getElementById("taskEvents");target.textContent="Loading…";api("/v1/tasks/"+encodeURIComponent(id)+"/events").then(function(d){target.innerHTML=d.events.length?\'<div class="list">\'+d.events.map(function(x){return \'<article class="item"><div class="row between"><strong>\'+esc(x.event_type)+\'</strong><span class="muted">\'+when(x.created_at)+\'</span></div><p>\'+esc(x.detail)+\'</p></article>\';}).join("")+\'</div>\':empty("No events.");}).catch(function(x){target.textContent=x.message;});return;}',
'var decision=e.target.closest("button[data-decision]");if(decision){var id=decision.getAttribute("data-id"),reason=app.querySelector(\'[data-reason="\'+id+\'"]\').value.trim();if(!reason||!window.confirm("Record this approval decision in D1?"))return;decision.disabled=true;call("/v1/approvals/"+encodeURIComponent(id)+"/decision",{method:"POST",stepUp:true,body:JSON.stringify({decision:decision.getAttribute("data-decision"),reason:reason})}).then(load).catch(function(x){decision.disabled=false;window.alert(x.message);});return;}',
'var step=e.target.closest("button[data-step]");if(step){var id=step.getAttribute("data-id"),reason=app.querySelector(\'[data-reason="\'+id+\'"]\').value.trim(),hash=app.querySelector(\'[data-hash="\'+id+\'"]\').value.trim();if(!reason||hash.length<16){window.alert("Enter a reason and at least 16 characters of the exact action hash.");return;}if(!window.confirm("Approve or reject this exact immutable step action?"))return;step.disabled=true;call("/v1/step-approvals/"+encodeURIComponent(id)+"/decision",{method:"POST",stepUp:true,body:JSON.stringify({decision:step.getAttribute("data-step"),reason:reason,actionHashPrefix:hash})}).then(load).catch(function(x){step.disabled=false;window.alert(x.message);});return;}',
'var save=e.target.closest("#saveMemory");if(save){var key=document.getElementById("memoryKey").value.trim(),value=document.getElementById("memoryValue").value.trim();if(!key||!value)return;save.disabled=true;api("/v1/memory",{method:"POST",body:JSON.stringify({key:key,value:value})}).then(load).catch(function(x){save.disabled=false;window.alert(x.message);});return;}',
'var del=e.target.closest("button[data-delete-memory]");if(del){if(!window.confirm("Delete this memory record from D1?"))return;del.disabled=true;call("/v1/memory/"+encodeURIComponent(del.getAttribute("data-delete-memory")),{method:"DELETE",stepUp:true}).then(load).catch(function(x){del.disabled=false;window.alert(x.message);});return;}',
'var saveKey=e.target.closest("button[data-save-provider]");if(saveKey){var provider=saveKey.getAttribute("data-save-provider"),field=app.querySelector(\'[data-provider-key="\'+provider+\'"]\'),key=field?field.value:"";if(key.trim().length<16){window.alert("Enter a provider API key with at least 16 characters.");return;}if(!window.confirm("Write this provider key to the CloudPilot Worker Secret? This does not select the provider or start inference."))return;saveKey.disabled=true;call("/v1/providers/"+encodeURIComponent(provider)+"/credential",{method:"PUT",stepUp:true,body:JSON.stringify({apiKey:key})}).then(function(){if(field)field.value="";load();}).catch(function(x){saveKey.disabled=false;window.alert(x.message);});}});',
'load();})();</script></main></body></html>'
].join("\n");
