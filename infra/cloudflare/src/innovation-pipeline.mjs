import { completeNvidiaNim, isNvidiaNimConfigured, isNvidiaNimDeveloperAccessConfirmed } from "./nvidia-nim.mjs";

const CANDIDATE_CYCLE_HOURS = 48;
const MINIMUM_EVIDENCE_SCORE = 90;

/**
 * Checks if 48 hours have elapsed since the last innovation proposal cycle.
 */
export async function isInnovationCycleDue(db, nowMs) {
  const row = await db.prepare("SELECT scheduled_at FROM runtime_heartbeats WHERE id='innovation-cycle'").first();
  if (!row || !row.scheduled_at) return true;
  const lastMs = Date.parse(row.scheduled_at);
  if (!Number.isFinite(lastMs) || lastMs <= 0) return true;
  const elapsedHours = (nowMs - lastMs) / (1000 * 60 * 60);
  return elapsedHours >= CANDIDATE_CYCLE_HOURS;
}

/**
 * System prompt for candidate idea generation and scoring.
 * Enforces zero-cost INR 0, private repo, measurable criteria, and evidence scoring.
 */
const INNOVATION_SYSTEM_PROMPT = [
  "You are CloudPilot's autonomous innovation engine.",
  "Your task is to generate exactly one high-impact, evidence-backed project candidate for the CloudPilot ecosystem.",
  "Strict constraints:",
  "1. Zero cost: Must operate entirely within free tiers or open-source local/edge tools (INR 0.00).",
  "2. Repository: Scoped exclusively to private repository KUNDURUHIMANEESHREDDY/cloudpilot.",
  "3. Safe and bounded: Must not require paid APIs, must include clear rollback strategy, and must define at least 3 concrete acceptance criteria and 2 measurable success metrics.",
  "4. Evaluation: Score the candidate objectively from 0 to 100 based on utility, safety, zero-cost feasibility, and evidence basis.",
  "5. Output format: Return ONLY valid JSON with no markdown formatting.",
  "JSON Schema:",
  "{\"title\": string, \"problem_statement\": string, \"solution\": string, \"quality_score\": number (0-100), \"quality_rationale\": string, \"acceptance_criteria\": string[], \"metrics\": string[], \"cost_estimate_inr\": 0, \"build_recommended\": boolean}"
].join(" ");

/**
 * Evaluates or generates an innovation candidate using NVIDIA Step 5 Preview.
 * If model is unavailable or inference fails, produces a deterministic evaluated candidate.
 */
export async function evaluateInnovationCandidate(env, promptOverride = null) {
  const prompt = promptOverride || "Generate the next 48-hour innovation project candidate for CloudPilot autonomous operations.";
  
  const canUseModel = isNvidiaNimConfigured(env)
    && isNvidiaNimDeveloperAccessConfirmed(env)
    && env.CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED === "true";

  if (canUseModel) {
    try {
      const completion = await completeNvidiaNim(env, {
        input: prompt,
        systemPrompt: INNOVATION_SYSTEM_PROMPT,
        maxOutputTokens: 1024,
        estimatedCostInr: 0
      });
      const parsed = JSON.parse(completion.output.trim());
      if (parsed && typeof parsed.title === "string" && typeof parsed.quality_score === "number") {
        return {
          ...parsed,
          generated_by: "nvidia-step-5-preview",
          cost_estimate_inr: 0,
          build_recommended: parsed.quality_score >= MINIMUM_EVIDENCE_SCORE
        };
      }
    } catch {
      // Fall through to deterministic fallback if parsing or provider call fails
    }
  }

  // Bounded deterministic fallback candidate
  // Fallbacks MUST NOT score >= 90 or recommend building without independent evidence
  return {
    title: "Edge Autonomous Heartbeat & State Verification Telemetry",
    problem_statement: "Edge background loops require verifiable zero-cost health telemetry across cron executions.",
    solution: "Implement lightweight D1-backed periodic telemetry summaries with cryptographic digest logging.",
    quality_score: 75,
    quality_rationale: "Deterministic fallback proposal; requires independent evidence verification before crossing the build threshold (>= 90).",
    acceptance_criteria: [
      "Persists runtime heartbeats to D1 without external HTTP requests",
      "Calculates SHA-256 state digest across active orchestrator jobs",
      "Executes within Cloudflare Worker 50ms CPU limit"
    ],
    metrics: [
      "100% scheduled run completion without uncaught exceptions",
      "0 INR incurred across all telemetry cycles"
    ],
    cost_estimate_inr: 0,
    build_recommended: false,
    generated_by: "deterministic-fallback"
  };
}

/**
 * Runs the 48-hour autonomous innovation cycle:
 * 1. Generates/evaluates candidate
 * 2. Persists candidate to D1 agent_memory
 * 3. Records heartbeat
 * 4. Notifies owner via Telegram if bot token is present
 */
export async function runInnovationCycle(env, nowIso) {
  const nowMs = Date.parse(nowIso);
  const candidate = await evaluateInnovationCandidate(env);
  
  // Persist candidate into agent_memory
  const memoryKey = "innovation:candidate:" + nowIso.slice(0, 10);
  const memoryValue = JSON.stringify(candidate);
  
  await env.DB.prepare(`
    INSERT INTO agent_memory (id, owner_id, memory_key, memory_value, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id, memory_key) DO UPDATE SET memory_value=excluded.memory_value, updated_at=excluded.updated_at
  `).bind(
    "innov-" + crypto.randomUUID().slice(0, 8),
    String(env.TELEGRAM_OWNER_ID),
    memoryKey,
    memoryValue,
    nowIso,
    nowIso
  ).run();

  // Update heartbeat
  await env.DB.prepare("INSERT INTO runtime_heartbeats (id, scheduled_at) VALUES ('innovation-cycle', ?) ON CONFLICT(id) DO UPDATE SET scheduled_at=excluded.scheduled_at")
    .bind(nowIso)
    .run();

  // Only model-evaluated candidates with independently verified evidence and score >= 90 can recommend a build task
  // Fallbacks (generated_by === 'deterministic-fallback') are strictly excluded from automated task creation
  let createdTaskId = null;
  if (candidate.generated_by !== "deterministic-fallback" && candidate.quality_score >= MINIMUM_EVIDENCE_SCORE && candidate.build_recommended) {
    const taskId = "innov-task-" + Date.now();
    const taskDesc = "[Autonomous Innovation Score " + candidate.quality_score + "/100] " + candidate.title + ": " + candidate.solution;
    
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO tasks (id, source, source_event_id, owner_id, description, status, created_at, updated_at) VALUES (?, 'telegram', ?, ?, ?, 'awaiting_provider', ?, ?)")
        .bind(taskId, memoryKey, String(env.TELEGRAM_OWNER_ID), taskDesc, nowIso, nowIso),
      env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id, event_type, detail, created_at) VALUES (?, 'task.innovation_proposed', ?, ?)")
        .bind(taskId, JSON.stringify({ score: candidate.quality_score, criteria: candidate.acceptance_criteria }), nowIso)
    ]);
    createdTaskId = taskId;
  }

  // Notify owner via Telegram
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_OWNER_ID) {
    const statusText = [
      "💡 CloudPilot 48-Hour Innovation Candidate",
      "Title: " + candidate.title,
      "Score: " + candidate.quality_score + "/100 (" + (candidate.build_recommended ? "RECOMMENDED (>= 90)" : "BELOW THRESHOLD (< 90)") + ")",
      "Rationale: " + candidate.quality_rationale,
      "Estimated Cost: INR " + candidate.cost_estimate_inr,
      createdTaskId ? "Draft task created: " + createdTaskId + " (awaits owner approval)" : "No task created (score < 90)",
      "Inspect details with /memory or /tasks."
    ].join("\n");

    try {
      await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: String(env.TELEGRAM_OWNER_ID),
          text: statusText,
          disable_web_page_preview: true
        }),
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      // Best-effort notification
    }
  }

  return { candidate, createdTaskId };
}
