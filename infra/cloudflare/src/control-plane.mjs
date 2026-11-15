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
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE control_plane_login_challenges SET status='consumed' WHERE id=? AND owner_id=? AND status='approved' AND expires_at>?").bind(id, owner, now),
    env.DB.prepare("INSERT INTO control_plane_sessions (token_hash,owner_id,created_at,expires_at,last_seen_at) VALUES (?,?,?,?,?)").bind(tokenHash, owner, now, expiresAt, now),
  ]);
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) throw new ControlPlaneError(409, "dashboard_login_concurrently_consumed");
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
  const now = new Date().toISOString();
  const counts = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM tasks WHERE owner_id=?) AS tasks," +
    "(SELECT COUNT(*) FROM task_approvals WHERE owner_id=? AND status='pending' AND expires_at>?) AS pending_task_approvals," +
    "(SELECT COUNT(*) FROM orchestrator_step_approvals WHERE owner_id=? AND status='pending' AND expires_at>?) AS pending_step_approvals," +
    "(SELECT COUNT(*) FROM agent_memory WHERE owner_id=? AND (expires_at IS NULL OR expires_at>?)) AS memories," +
    "(SELECT COUNT(*) FROM orchestrator_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.owner_id=? AND j.status IN ('pending','retry','leased','blocked')) AS active_jobs," +
    "(SELECT COUNT(*) FROM orchestrator_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.owner_id=? AND j.status='dead_letter') AS dead_letter_jobs"
  ).bind(owner, owner, now, owner, now, owner, now, owner, owner).first();
  let ready = null;
  try { ready = await edgeReadiness(env); } catch {}
  return {
    database: { status: "connected", provider: "cloudflare-d1", database_id: String(env.CLOUDPILOT_D1_DATABASE_ID || "configured") },
    counts: counts || {},
    readiness: ready ? {
      edge_ready: ready.ready === true,
      planner: ready.planner || env.CLOUDPILOT_PLANNER_MODE || "unknown",
      inference: ready.inference || null,
      autonomy: ready.autonomy || null,
      memory: ready.memory || null,
    } : { edge_ready: false, reason: "edge_readiness_unavailable" },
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
'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>CloudPilot Control Plane</title>',
'<style nonce="__NONCE__">:root{color-scheme:dark;--bg:#0b1220;--surface:#111c2e;--line:#293950;--text:#e6edf7;--muted:#9cacc2;--accent:#58b6e8;--ok:#4ecb91;--warn:#e9b45c;--bad:#f07878}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 "Segoe UI",system-ui,sans-serif}header{display:flex;align-items:center;gap:14px;padding:16px 22px;border-bottom:1px solid var(--line);position:sticky;top:0;background:#0b1220;z-index:2}.brand{font-size:18px;font-weight:750}.muted{color:var(--muted);font-size:12px}.grow{flex:1}.pill,.tag{border:1px solid var(--line);border-radius:999px;padding:3px 9px;color:var(--muted);font-size:11px}.tag.ok{color:var(--ok)}.tag.bad{color:var(--bad)}.tag.warn{color:var(--warn)}button,input,textarea{font:inherit}button{cursor:pointer;border:1px solid var(--line);background:#17243a;color:var(--text);border-radius:8px;padding:8px 12px}button:hover{border-color:var(--accent)}button:disabled{opacity:.5;cursor:wait}.primary{background:#14527b}.danger{color:#ff9e9e}.tabs{display:flex;gap:6px;padding:10px 22px;border-bottom:1px solid var(--line);overflow:auto}.tabs button{background:transparent;border-color:transparent;color:var(--muted);white-space:nowrap}.tabs button[aria-current=true]{background:#17334c;color:#d7f0ff;border-color:#275675}main{max-width:1250px;margin:auto;padding:22px}.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(210px,1fr))}.panel{background:var(--surface);border:1px solid var(--line);border-radius:11px;padding:16px;margin-bottom:14px}.panel h2{font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin:0 0 12px}.metric .value{font-size:28px;font-weight:750}.list{display:grid;gap:10px}.item{border:1px solid var(--line);border-radius:9px;padding:12px}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.between{justify-content:space-between}.field{margin:10px 0}.field label{display:block;color:var(--muted);font-size:11px;text-transform:uppercase;margin-bottom:5px}input,textarea{width:100%;padding:9px;border:1px solid var(--line);border-radius:8px;background:#0c1728;color:var(--text)}textarea{min-height:85px}.empty,.notice{padding:15px;border:1px dashed var(--line);border-radius:9px;color:var(--muted)}.notice.warn{color:var(--warn)}.notice.bad{color:var(--bad)}table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}.mono{font:11px ui-monospace,Consolas,monospace;word-break:break-all}.signin{max-width:450px;margin:9vh auto}.signin .panel{padding:22px}@media(max-width:640px){header{padding:12px}main{padding:14px}.tabs{padding:8px 12px}}</style></head>',
'<body><header><div class="brand">CloudPilot <span class="muted">Cloudflare D1 control plane</span></div><div class="grow"></div><span class="pill" id="connection">locked</span><button id="refresh" type="button">Refresh</button><button id="lock" class="danger" type="button">Lock</button></header>',
'<section id="signin" class="signin"><div class="panel"><h1>Unlock control plane</h1><p class="muted">Sign in through your existing private CloudPilot Telegram bot. No API token or separate approval token is required.</p><button id="startLogin" class="primary" type="button">Sign in with Telegram</button><div id="loginProgress" class="notice" hidden></div><p id="loginError" class="muted"></p></div></section>',
'<nav class="tabs" id="tabs" hidden><button data-tab="overview" aria-current="true">Overview</button><button data-tab="tasks">Tasks</button><button data-tab="approvals">Approvals</button><button data-tab="memory">Memory</button><button data-tab="providers">Providers & keys</button></nav><main id="app" hidden></main>',
'<script nonce="__NONCE__">(function(){"use strict";var state={authenticated:false,checking:false,challengeId:"",code:"",pollTimer:null,tab:"overview"};var signin=document.getElementById("signin"),app=document.getElementById("app"),tabs=document.getElementById("tabs"),connection=document.getElementById("connection");',
'function esc(v){return String(v==null?"":v).replace(/[&<>"\\x27]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\x22":"&quot;","\\x27":"&#39;"}[c];});}function tone(v){var s=String(v||"unknown");return /ready|succeeded|approved|connected|enabled/i.test(s)?"ok":/failed|blocked|disabled|rejected|expired|false/i.test(s)?"bad":"warn";}function tag(v){return \'<span class="tag \'+tone(v)+\'">\'+esc(v||"unknown")+\'</span>\';}function when(v){if(!v)return "—";var d=new Date(v);return isNaN(d.getTime())?esc(v):esc(d.toLocaleString());}function empty(v){return \'<div class="empty">\'+esc(v)+\'</div>\';}function panel(title,body){return \'<section class="panel"><h2>\'+esc(title)+\'</h2>\'+body+\'</section>\';}',
'function api(path,options){options=options||{};var headers=Object.assign({"accept":"application/json"},options.headers||{});if(options.body!==undefined)headers["content-type"]="application/json";return fetch(path,{method:options.method||"GET",headers:headers,body:options.body,credentials:"same-origin",cache:"no-store",redirect:"error"}).then(function(r){return r.json().catch(function(){return {};}).then(function(data){if(!r.ok)throw new Error(data.error||("HTTP "+r.status));return data;});});}',
'function overview(d){var c=d.counts||{},r=d.readiness||{},a=r.autonomy||{},i=r.inference||{};return \'<div class="grid"><section class="panel metric"><div class="muted">Cloud database</div><div class="value">D1</div><div class="muted">\'+esc(d.database&&d.database.database_id||"connected")+\'</div></section><section class="panel metric"><div class="muted">Tasks</div><div class="value">\'+esc(c.tasks||0)+\'</div><div class="muted">Persisted in production D1</div></section><section class="panel metric"><div class="muted">Pending approvals</div><div class="value">\'+esc(Number(c.pending_task_approvals||0)+Number(c.pending_step_approvals||0))+\'</div></section><section class="panel metric"><div class="muted">Owner memories</div><div class="value">\'+esc(c.memories||0)+\'</div></section><section class="panel metric"><div class="muted">Active jobs</div><div class="value">\'+esc(c.active_jobs||0)+\'</div></section><section class="panel metric"><div class="muted">Dead letters</div><div class="value">\'+esc(c.dead_letter_jobs||0)+\'</div></section></div>\'+panel("Runtime configuration",\'<div class="row between"><span>Edge readiness</span>\'+tag(r.edge_ready===true?"ready":"not ready")+\'</div><div class="row between"><span>Planner</span><strong>\'+esc(r.planner||"unknown")+\'</strong></div><div class="row between"><span>Model planning</span>\'+tag(a.planning_enabled===true?"enabled":"disabled")+\'</div><div class="row between"><span>Agent execution config</span>\'+tag(a.execution_enabled===true?"enabled":"disabled")+\'</div><div class="row between"><span>Owner runtime switch</span>\'+tag(a.runtime_enabled===true?"enabled":"disabled")+\'</div><div class="row between"><span>Provider</span><strong>\'+esc(i.provider||"unknown")+\'</strong></div><div class="row between"><span>Inference</span>\'+tag(i.status||"unknown")+\'</div><p class="muted">This dashboard is read-only for runtime configuration. It never changes provider selection, runtime gates, or model settings.</p>\')+panel("Data boundary",\'<p class="muted">Operational tasks, approvals, orchestrator state, and owner memory are read from the existing Cloudflare D1 database. No local database or second cloud database is used. Legacy organization and intelligence records are not represented as migrated.</p>\');}',
'function tasks(d){var rows=d.tasks||[];if(!rows.length)return panel("Tasks",empty("No tasks are stored for this owner."));return panel("D1 task ledger",\'<table><thead><tr><th>Task</th><th>Status</th><th>Run</th><th>Steps</th><th>Updated</th><th></th></tr></thead><tbody>\'+rows.map(function(t){return \'<tr><td><strong>\'+esc(t.description)+\'</strong><div class="mono">\'+esc(t.id)+\'</div></td><td>\'+tag(t.status)+\'</td><td>\'+tag(t.run_state||"not started")+\'</td><td>\'+esc(t.step_count||0)+\'</td><td>\'+when(t.updated_at)+\'</td><td><button data-events="\'+esc(t.id)+\'" type="button">Events</button></td></tr>\';}).join("")+\'</tbody></table><div id="taskEvents"></div>\');}',
'function approvals(d){var tasks=d.tasks||[],steps=d.steps||[],html=\'<div class="grid"><section class="panel"><h2>Task approvals</h2>\';if(!tasks.length)html+=empty("No pending task approvals.");else html+=\'<div class="list">\'+tasks.map(function(a){return \'<article class="item"><strong>\'+esc(a.description)+\'</strong><div class="mono">\'+esc(a.id)+\'</div><p class="muted">Expires \'+when(a.expires_at)+\'</p><div class="field"><label>Decision reason</label><input data-reason="\'+esc(a.id)+\'" placeholder="Reason for this decision"></div><div class="row"><button class="primary" data-decision="approved" data-id="\'+esc(a.id)+\'">Approve</button><button class="danger" data-decision="rejected" data-id="\'+esc(a.id)+\'">Reject</button></div></article>\';}).join("")+\'</div>\';html+=\'</section><section class="panel"><h2>Exact step approvals</h2>\';if(!steps.length)html+=empty("No pending per-step approvals.");else html+=\'<div class="list">\'+steps.map(function(a){return \'<article class="item"><strong>\'+esc(a.tool)+\' · \'+esc(a.agent)+\'</strong><p class="muted">\'+esc(a.description)+\'</p><div class="mono">Approval \'+esc(a.id)+\'<br>SHA-256 \'+esc(a.action_hash)+\'</div><div class="field"><label>Action hash prefix</label><input data-hash="\'+esc(a.id)+\'" value="\'+esc(String(a.action_hash||"").slice(0,16))+\'"></div><div class="field"><label>Decision reason</label><input data-reason="\'+esc(a.id)+\'"></div><div class="row"><button class="primary" data-step="approved" data-id="\'+esc(a.id)+\'">Approve exact action</button><button class="danger" data-step="rejected" data-id="\'+esc(a.id)+\'">Reject</button></div></article>\';}).join("")+\'</div>\';return html+\'</section></div><p class="muted">Approvals preserve the current D1 action-hash, runtime, provider, entitlement, and evaluator gates.</p>\';}',
'function memory(d){var rows=d.memories||[];return panel("Add or update owner memory",\'<div class="field"><label>Memory key</label><input id="memoryKey" maxlength="80" placeholder="project.architecture"></div><div class="field"><label>Memory value</label><textarea id="memoryValue" maxlength="4000"></textarea></div><button id="saveMemory" class="primary" type="button">Save to D1</button>\')+panel("Owner memory",rows.length?\'<div class="list">\'+rows.map(function(m){return \'<article class="item"><div class="row between"><strong>\'+esc(m.memory_key)+\'</strong><button class="danger" data-delete-memory="\'+esc(m.id)+\'">Delete</button></div><p>\'+esc(m.memory_value)+\'</p><div class="muted">Source: \'+esc(m.source)+\' · Updated \'+when(m.updated_at)+\'</div></article>\';}).join("")+\'</div>\':empty("No non-expired memory records."));}',
'function providers(d){var s=d.status||{},c=d.credentials||{},list=s.providers||[],map={};(c.providers||[]).forEach(function(x){map[x.provider]=x;});var html=panel("Active external inference",\'<div class="row between"><strong>\'+esc(s.active_provider||"unknown")+\'</strong>\'+tag(s.inference_status||"unknown")+\'</div><p class="muted">Edge \'+esc(s.edge_status||"unknown")+\' · Production eligible \'+(s.production_eligible?"yes":"no")+\'</p><p class="muted">Cloudflare hosts storage and execution only. Cloudflare-hosted models are not used.</p>\');html+=panel("Provider credentials",c.management_ready?\'<p class="muted">Keys are sent to the Worker and written as Worker Secrets. Values are never stored in D1, returned, or logged.</p>\':\'<div class="notice warn">Provider key management is not configured. The Worker needs CLOUDFLARE_WORKER_SECRETS_API_TOKEN as a secret.</div>\');if(!list.length)html+=panel("Provider catalog",empty("Provider catalog is unavailable."));else html+=panel("External provider catalog",\'<div class="list">\'+list.map(function(p){var id=p.id||p.provider,x=map[id],binding=p.credential_binding||(x&&x.binding);return \'<article class="item"><div class="row between"><strong>\'+esc(p.name||id)+\'</strong>\'+tag(p.adapter_status||p.status||"registered")+\'</div><div class="muted">\'+esc(p.protocol||"") + " · " + esc(p.endpoint||p.endpoint_mode||"external endpoint")+\'</div>\'+(binding?\'<p>Secret: \'+tag(x&&x.configured?"present · protected":"not configured")+\'</p>\':"")+(binding&&c.management_ready?\'<div class="field"><label>Set or replace API key</label><input type="password" autocomplete="new-password" data-provider-key="\'+esc(id)+\'"></div><button class="primary" data-save-provider="\'+esc(id)+\'">Save key to Worker Secret</button>\':"")+(p.production_restriction?\'<p class="muted">Restriction: \'+esc(p.production_restriction)+\'</p>\':"")+\'</article>\';}).join("")+\'</div>\');return html;}',
'function render(d){var html=state.tab==="tasks"?tasks(d):state.tab==="approvals"?approvals(d):state.tab==="memory"?memory(d):state.tab==="providers"?providers(d):overview(d);app.innerHTML=html;connection.innerHTML=\'<span class="tag ok">D1 connected</span>\';}',
'function call(path,options){return api(path,options||{});}function showSignin(message){signin.hidden=false;tabs.hidden=true;app.hidden=true;connection.textContent="locked";if(message)document.getElementById("loginError").textContent=message;}function load(){if(!state.authenticated){if(state.checking)return;state.checking=true;api("/v1/auth/session").then(function(){state.authenticated=true;state.checking=false;load();}).catch(function(){state.checking=false;showSignin("");});return;}signin.hidden=true;tabs.hidden=false;app.hidden=false;app.innerHTML=\'<div class="panel">Loading from Cloudflare D1…</div>\';var req=state.tab==="overview"?api("/v1/overview"):state.tab==="tasks"?api("/v1/tasks?limit=100"):state.tab==="approvals"?api("/v1/approvals"):state.tab==="memory"?api("/v1/memory?limit=100"):Promise.all([api("/v1/providers"),api("/v1/providers/credentials")]).then(function(r){return{status:r[0],credentials:r[1]};});req.then(render).catch(function(e){if(e.message==="unauthorized"||e.message==="session_expired_or_invalid"){state.authenticated=false;showSignin("Your dashboard session expired. Sign in again.");return;}connection.textContent="request failed";app.innerHTML=\'<div class="notice bad">\'+esc(e.message)+\'</div>\';});}function pollLogin(){if(!state.challengeId||!state.code)return;api("/v1/auth/telegram/poll",{method:"POST",body:JSON.stringify({challenge_id:state.challengeId,code:state.code})}).then(function(d){if(d.status==="authenticated"){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;state.authenticated=true;state.challengeId="";state.code="";document.getElementById("loginProgress").hidden=true;load();}}).catch(function(e){if(/expired|not_found|already_used|invalid_dashboard_login_code/i.test(e.message)){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;state.challengeId="";state.code="";document.getElementById("loginError").textContent=e.message+" Start a new login.";document.getElementById("startLogin").disabled=false;}});}function startLogin(){var button=document.getElementById("startLogin"),progress=document.getElementById("loginProgress");button.disabled=true;document.getElementById("loginError").textContent="";api("/v1/auth/telegram/start",{method:"POST",body:JSON.stringify({})}).then(function(d){state.challengeId=d.challenge_id;state.code=d.code;progress.hidden=false;progress.textContent="Open your private CloudPilot Telegram chat and send the /dashboard_login command: "+d.command+". This code expires in five minutes. Keep this page open.";state.pollTimer=setInterval(pollLogin,2500);pollLogin();}).catch(function(e){button.disabled=false;document.getElementById("loginError").textContent=e.message;});}',

'document.getElementById("startLogin").addEventListener("click",startLogin);document.getElementById("refresh").addEventListener("click",load);document.getElementById("lock").addEventListener("click",function(){if(state.pollTimer)clearInterval(state.pollTimer);state.pollTimer=null;api("/v1/auth/logout",{method:"POST"}).catch(function(){}).then(function(){state.authenticated=false;state.challengeId="";state.code="";showSignin("Signed out.");});});',
'tabs.addEventListener("click",function(e){var b=e.target.closest("button[data-tab]");if(!b)return;state.tab=b.getAttribute("data-tab");Array.prototype.forEach.call(tabs.querySelectorAll("button"),function(x){x.setAttribute("aria-current",x===b?"true":"false");});load();});',
'app.addEventListener("click",function(e){var ev=e.target.closest("button[data-events]");if(ev){var id=ev.getAttribute("data-events"),target=document.getElementById("taskEvents");target.textContent="Loading…";api("/v1/tasks/"+encodeURIComponent(id)+"/events").then(function(d){target.innerHTML=d.events.length?\'<div class="list">\'+d.events.map(function(x){return \'<article class="item"><div class="row between"><strong>\'+esc(x.event_type)+\'</strong><span class="muted">\'+when(x.created_at)+\'</span></div><p>\'+esc(x.detail)+\'</p></article>\';}).join("")+\'</div>\':empty("No events.");}).catch(function(x){target.textContent=x.message;});return;}',
'var decision=e.target.closest("button[data-decision]");if(decision){var id=decision.getAttribute("data-id"),reason=app.querySelector(\'[data-reason="\'+id+\'"]\').value.trim();if(!reason||!window.confirm("Record this approval decision in D1?"))return;decision.disabled=true;call("/v1/approvals/"+encodeURIComponent(id)+"/decision",{method:"POST",stepUp:true,body:JSON.stringify({decision:decision.getAttribute("data-decision"),reason:reason})}).then(load).catch(function(x){decision.disabled=false;window.alert(x.message);});return;}',
'var step=e.target.closest("button[data-step]");if(step){var id=step.getAttribute("data-id"),reason=app.querySelector(\'[data-reason="\'+id+\'"]\').value.trim(),hash=app.querySelector(\'[data-hash="\'+id+\'"]\').value.trim();if(!reason||hash.length<16){window.alert("Enter a reason and at least 16 characters of the exact action hash.");return;}if(!window.confirm("Approve or reject this exact immutable step action?"))return;step.disabled=true;call("/v1/step-approvals/"+encodeURIComponent(id)+"/decision",{method:"POST",stepUp:true,body:JSON.stringify({decision:step.getAttribute("data-step"),reason:reason,actionHashPrefix:hash})}).then(load).catch(function(x){step.disabled=false;window.alert(x.message);});return;}',
'var save=e.target.closest("#saveMemory");if(save){var key=document.getElementById("memoryKey").value.trim(),value=document.getElementById("memoryValue").value.trim();if(!key||!value)return;save.disabled=true;api("/v1/memory",{method:"POST",body:JSON.stringify({key:key,value:value})}).then(load).catch(function(x){save.disabled=false;window.alert(x.message);});return;}',
'var del=e.target.closest("button[data-delete-memory]");if(del){if(!window.confirm("Delete this memory record from D1?"))return;del.disabled=true;call("/v1/memory/"+encodeURIComponent(del.getAttribute("data-delete-memory")),{method:"DELETE",stepUp:true}).then(load).catch(function(x){del.disabled=false;window.alert(x.message);});return;}',
'var saveKey=e.target.closest("button[data-save-provider]");if(saveKey){var provider=saveKey.getAttribute("data-save-provider"),field=app.querySelector(\'[data-provider-key="\'+provider+\'"]\'),key=field?field.value:"";if(key.trim().length<16){window.alert("Enter a provider API key with at least 16 characters.");return;}if(!window.confirm("Write this provider key to the CloudPilot Worker Secret? This does not select the provider or start inference."))return;saveKey.disabled=true;call("/v1/providers/"+encodeURIComponent(provider)+"/credential",{method:"PUT",stepUp:true,body:JSON.stringify({apiKey:key})}).then(function(){if(field)field.value="";load();}).catch(function(x){saveKey.disabled=false;window.alert(x.message);});}});',
'load();})();</script></main></body></html>'
].join("\n");
