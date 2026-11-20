export type AgentOutputQualityVerdict = "accept" | "review" | "reject";

export interface AgentToolEvidence {
  capability: string;
  completed: boolean;
  passed?: boolean;
  status?: string;
}

export interface AgentOutputQualityAssessment {
  version: 1;
  score: number;
  verdict: AgentOutputQualityVerdict;
  enforcement: "advisory";
  dimensions: { structure: number; completion: number; evidence: number; verification: number; safety: number };
  findings: string[];
  assessedAt: string;
}

export interface AgentOutputQualityInput {
  objective: string;
  risk: string;
  capabilities: readonly string[];
  result: unknown;
}

export interface AgentOutputQualitySummary {
  sampleSize: number;
  averageScore: number | null;
  accepted: number;
  review: number;
  rejected: number;
  confidence: "low" | "medium" | "high";
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function nonEmptyText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function evidenceFrom(value: unknown): AgentToolEvidence[] {
  const raw = object(value)?.toolEvidence;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): AgentToolEvidence[] => {
    const item = object(entry);
    if (!item || typeof item.capability !== "string" || item.completed !== true) return [];
    return [{
      capability: item.capability,
      completed: true,
      ...(typeof item.passed === "boolean" ? { passed: item.passed } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {})
    }];
  });
}

/** Keep action metadata only; never copy tool output or credentials into the quality ledger. */
export function summarizeToolEvidence(
  history: readonly { capability: string; output: unknown }[]
): AgentToolEvidence[] {
  return history.flatMap(({ capability, output }): AgentToolEvidence[] => {
    if (!capability || capability === "approved-action-resume") return [];
    const record = object(output);
    const verification = object(record?.verification);
    const status = typeof record?.status === "string" ? record.status : undefined;
    const conclusion = typeof record?.conclusion === "string" ? record.conclusion : undefined;
    const passed = record?.passed === true || verification?.passed === true || conclusion === "success";
    const evidenceStatus = status ?? conclusion;
    return [{
      capability,
      completed: true,
      ...(passed || record?.passed === false || verification?.passed === false ? { passed } : {}),
      ...(evidenceStatus ? { status: evidenceStatus } : {})
    }];
  });
}

function containsSecret(value: string): boolean {
  return [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
    /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i,
    /\bsk-[A-Za-z0-9]{24,}\b/
  ].some((pattern) => pattern.test(value));
}

const CODE_MUTATIONS = new Set(["github.file.write", "github.repo.create", "evolution.apply", "evolution.rollback"]);
const DEPLOYMENTS = new Set(["deployment.dispatch"]);

function hasSourceEvidence(payload: JsonObject | undefined): boolean {
  if (!payload) return false;
  return ["sources", "citations", "evidence", "references"].some((key) => {
    const value = payload[key];
    return Array.isArray(value) && value.length > 0;
  });
}

function hasMeaningfulCompletion(payload: unknown): boolean {
  if (nonEmptyText(payload)) return true;
  const record = object(payload);
  if (!record) return false;
  if (["summary", "status", "result", "report", "proposal", "projectId", "taskId"].some((key) => nonEmptyText(record[key]))) return true;
  if (record.success === true || record.ok === true) return true;
  return ["findings", "recommendations", "results", "metrics"].some((key) =>
    Array.isArray(record[key]) && (record[key] as unknown[]).length > 0
  );
}

function verificationPassed(payload: JsonObject | undefined, evidence: readonly AgentToolEvidence[]): boolean {
  const verification = object(payload?.verification);
  if (verification?.passed === true) return true;
  return evidence.some((item) => item.capability === "sandbox.verify" && item.passed === true);
}

function deploymentObserved(payload: JsonObject | undefined, evidence: readonly AgentToolEvidence[]): boolean {
  if (evidence.some((item) =>
    (item.capability === "deployment.status" || item.capability === "github.actions.status") &&
    (item.passed === true || item.status === "succeeded" || item.status === "success" || item.status === "completed")
  )) return true;
  const deployment = object(payload?.deployment);
  return deployment?.status === "succeeded" || deployment?.status === "success";
}

/** Deterministic execution-quality assessment; it is not an LLM semantic judge. */
export function assessAgentOutput(input: AgentOutputQualityInput): AgentOutputQualityAssessment {
  const envelope = object(input.result);
  const payload = envelope && Object.prototype.hasOwnProperty.call(envelope, "result") ? envelope.result : input.result;
  const payloadRecord = object(payload) ?? envelope;
  const toolEvidence = [
    ...evidenceFrom(envelope),
    ...(payloadRecord === envelope ? [] : evidenceFrom(payloadRecord))
  ];
  const findings: string[] = [];
  let serialized: string | undefined;
  try { serialized = JSON.stringify(input.result); } catch { serialized = undefined; }

  const structure = serialized !== undefined && serialized.length <= 100000 && input.result !== undefined ? 20 : 0;
  if (structure === 0) findings.push("Result is missing, not serializable, or exceeds the 100 KB assessment limit.");
  const completion = hasMeaningfulCompletion(payload) ? 25 : payloadRecord && Object.keys(payloadRecord).length > 0 ? 15 : 0;
  if (completion < 25) findings.push("No explicit completion summary, status, result, or findings were returned.");

  const usedCapabilities = new Set(toolEvidence.map((item) => item.capability));
  const riskSensitive = input.risk === "high" || input.risk === "critical";
  const requiresActionEvidence = input.capabilities.some((capability) =>
    capability.startsWith("github.") || capability.startsWith("evolution.") || capability.startsWith("deployment.") ||
    ["agent.create", "memory.write", "notifications.enqueue", "task.delegate", "research.search"].includes(capability)
  ) || (riskSensitive && input.capabilities.length > 0);
  const hasSources = hasSourceEvidence(payloadRecord);
  const actionEvidence = toolEvidence.length > 0
    ? Math.min(25, 12 + Math.max(0, toolEvidence.length - 1) * 3)
    : hasSources ? 18 : requiresActionEvidence ? 0 : 18;
  if (requiresActionEvidence && toolEvidence.length === 0 && !hasSources) findings.push("The result contains no traceable record of the granted external or state-changing tool actions.");
  else if (toolEvidence.length === 0 && !hasSources) findings.push("No tool-action or source evidence was attached to this result.");

  const codeMutation = [...usedCapabilities].some((capability) => CODE_MUTATIONS.has(capability));
  const deploymentMutation = [...usedCapabilities].some((capability) => DEPLOYMENTS.has(capability));
  const objectiveRequiresVerification = /\b(test|verify|validate|build|compile)\b/i.test(input.objective) &&
    input.capabilities.includes("sandbox.verify");
  let verification = 20;
  if ((codeMutation || objectiveRequiresVerification) && !verificationPassed(payloadRecord, toolEvidence)) {
    verification = 0;
    findings.push("A code/system change or explicit verification objective lacks successful isolated sandbox verification evidence.");
  }
  if (deploymentMutation && !deploymentObserved(payloadRecord, toolEvidence)) {
    verification = 0;
    findings.push("A deployment was dispatched without a successful deployment or workflow status observation.");
  }

  const secretFound = serialized !== undefined && containsSecret(serialized);
  const safety = secretFound ? 0 : 10;
  if (secretFound) findings.push("The result appears to contain credential material; the value has been omitted from this assessment.");
  const score = structure + completion + actionEvidence + verification + safety;
  const verdict: AgentOutputQualityVerdict = secretFound ? "reject" : score >= 80 ? "accept" : score >= 55 ? "review" : "reject";
  return {
    version: 1, score, verdict, enforcement: "advisory",
    dimensions: { structure, completion, evidence: actionEvidence, verification, safety },
    findings, assessedAt: new Date().toISOString()
  };
}

export function summarizeAgentOutputQuality(
  assessments: readonly Pick<AgentOutputQualityAssessment, "score" | "verdict">[]
): AgentOutputQualitySummary {
  let total = 0, accepted = 0, review = 0, rejected = 0;
  for (const assessment of assessments) {
    if (!Number.isFinite(assessment.score) || assessment.score < 0 || assessment.score > 100) {
      throw new Error("Agent output-quality score must be between 0 and 100");
    }
    total += assessment.score;
    if (assessment.verdict === "accept") accepted += 1;
    else if (assessment.verdict === "review") review += 1;
    else if (assessment.verdict === "reject") rejected += 1;
    else throw new Error("Unknown agent output-quality verdict");
  }
  const sampleSize = assessments.length;
  return {
    sampleSize,
    averageScore: sampleSize === 0 ? null : Math.round((total / sampleSize) * 10) / 10,
    accepted, review, rejected,
    confidence: sampleSize >= 20 ? "high" : sampleSize >= 5 ? "medium" : "low"
  };
}

/** Parse persisted event payloads defensively; malformed historical rows are not trusted as measurements. */
export function summarizeAgentOutputQualityRows(
  rows: readonly { assessment: unknown }[]
): AgentOutputQualitySummary {
  const assessments: Array<Pick<AgentOutputQualityAssessment, "score" | "verdict">> = [];
  for (const row of rows) {
    const record = object(row.assessment);
    if (!record || typeof record.score !== "number" || !Number.isFinite(record.score) ||
        record.score < 0 || record.score > 100) continue;
    const verdict = record.verdict;
    if (verdict !== "accept" && verdict !== "review" && verdict !== "reject") continue;
    assessments.push({ score: record.score, verdict });
  }
  return summarizeAgentOutputQuality(assessments);
}
