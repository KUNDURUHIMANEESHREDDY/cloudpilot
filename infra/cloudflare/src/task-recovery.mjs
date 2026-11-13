/**
 * Recover legacy provider-held tasks into the D1-native owner-review lifecycle.
 *
 * This path is intentionally deterministic and side-effect free: it does not
 * call a model provider, enqueue a message, dispatch a tool, or execute a task.
 * D1 uniqueness constraints plus INSERT OR IGNORE and guarded transitions make
 * repeated/concurrent scheduler invocations idempotent.
 */
export async function recoverAwaitingProviderTasks(db, ownerId, now, limit = 10) {
  const owner = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!owner || !db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    return { recovered: 0, reason: "recovery_store_or_owner_unavailable" };
  }
  const currentMs = Date.parse(now);
  if (!Number.isFinite(currentMs)) throw new Error("Recovery timestamp must be a valid ISO date");
  const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 25)) : 10;

  const pending = await db.prepare(`
    SELECT t.id, t.description, t.created_at
    FROM tasks t
    WHERE t.owner_id=?
      AND t.status='awaiting_provider'
      AND NOT EXISTS (SELECT 1 FROM task_approvals a WHERE a.task_id=t.id)
    ORDER BY t.created_at, t.id
    LIMIT ?
  `).bind(owner, boundedLimit).all();

  let recovered = 0;
  const recoveredTaskIds = [];
  for (const task of pending?.results || []) {
    const taskId = String(task.id);
    const description = String(task.description || "").trim().slice(0, 4000);
    if (!taskId || !description) continue;

    const approvalId = crypto.randomUUID();
    const runId = "run-" + taskId;
    const jobId = "orch-" + taskId;
    const expiresAt = new Date(currentMs + 24 * 60 * 60 * 1000).toISOString();
    const objective = description;
    const plan = {
      version: 2,
      controller: "cloudpilot-central-orchestrator",
      mode: "deterministic_fallback",
      title: description.slice(0, 120),
      objective,
      steps: [{
        id: "step-1",
        agent: "analyst",
        tool: "none",
        description: "Review the recovered task scope and prepare a bounded, evidence-backed proposal. No external action is authorized by this draft.",
        acceptance_criteria: "Return a reviewable proposal, explicit assumptions, verification criteria, and unresolved risks; do not invoke external tools.",
        risk: "low",
        depends_on: [],
        tool_input: {},
        status: "blocked_pending_approval",
      }],
      review: { status: "pending", required: true },
      execution: {
        enabled: false,
        reason: "Recovered from the legacy awaiting_provider queue. Explicit owner approval is required; production inference and tool dispatch remain disabled.",
      },
      recovery: {
        source_state: "awaiting_provider",
        recovered_at: now,
        execution_attempted: false,
      },
    };

    const statements = [
      db.prepare("INSERT OR IGNORE INTO task_approvals (id,task_id,owner_id,status,created_at,expires_at) VALUES (?,?,?,'pending',?,?)")
        .bind(approvalId, taskId, owner, now, expiresAt),
      db.prepare("UPDATE tasks SET status='waiting_approval',updated_at=? WHERE id=? AND owner_id=? AND status='awaiting_provider' AND EXISTS (SELECT 1 FROM task_approvals WHERE task_id=? AND owner_id=? AND status='pending')")
        .bind(now, taskId, owner, taskId, owner),
      db.prepare("INSERT OR IGNORE INTO task_runs (id,task_id,state,attempt_count,max_attempts,created_at,updated_at) VALUES (?,?, 'waiting_approval',0,3,?,?)")
        .bind(runId, taskId, now, now),
      db.prepare("UPDATE task_runs SET state='waiting_approval',last_error='Recovered for explicit owner review; no inference or tool dispatch was attempted',updated_at=? WHERE task_id=? AND state IN ('awaiting_provider','awaiting_pipeline') AND EXISTS (SELECT 1 FROM task_approvals WHERE task_id=? AND owner_id=? AND status='pending')")
        .bind(now, taskId, taskId, owner),
      db.prepare("INSERT OR IGNORE INTO execution_plans (id,task_id,plan_version,provider,model,status,plan_json,created_at,updated_at) VALUES (?, ?, 2, 'disabled', 'none', 'draft', ?, ?, ?)")
        .bind("plan-" + taskId, taskId, JSON.stringify(plan), now, now),
      db.prepare("INSERT OR IGNORE INTO orchestrator_jobs (id,task_id,status,attempt_count,max_attempts,next_attempt_at,last_error,created_at,updated_at) VALUES (?,?,'blocked',0,5,?,?,?,?)")
        .bind(jobId, taskId, expiresAt, "Recovered for owner review; execution is blocked pending explicit approval and production provider eligibility.", now, now),
      db.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)")
        .bind(taskId, "task.recovered_for_owner_review", JSON.stringify({
          source_state: "awaiting_provider",
          approval_id: approvalId,
          execution_attempted: false,
          provider_dispatch: "not attempted",
          reason: "Legacy provider hold converted to D1-native owner review.",
        }), now),
      db.prepare("INSERT INTO task_run_events (run_id,event_type,detail,created_at) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM task_run_events WHERE run_id=? AND event_type=?)")
        .bind(runId, "run.waiting_approval", "Recovered task is waiting for explicit owner review. No inference or tool was dispatched.", now, runId, "run.waiting_approval"),
      db.prepare("INSERT INTO orchestrator_events (job_id,task_id,event_type,detail,created_at) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM orchestrator_events WHERE job_id=? AND event_type=?)")
        .bind(jobId, taskId, "orchestrator.recovered_for_owner_review", "Legacy awaiting_provider task moved to an explicit owner-review state. No provider request, queue dispatch, or tool execution occurred.", now, jobId, "orchestrator.recovered_for_owner_review"),
    ];

    await db.batch(statements);
    const review = await db.prepare("SELECT id,status FROM task_approvals WHERE task_id=? AND owner_id=?")
      .bind(taskId, owner).first();
    const state = await db.prepare("SELECT status FROM tasks WHERE id=? AND owner_id=?")
      .bind(taskId, owner).first();
    if (review?.status === "pending" && state?.status === "waiting_approval") {
      recovered++;
      recoveredTaskIds.push(taskId);
    }
  }

  return { recovered, taskIds: recoveredTaskIds };
}
