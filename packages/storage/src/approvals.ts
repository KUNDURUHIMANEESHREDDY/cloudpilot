import { createHash } from "node:crypto";
import { Pool } from "pg";
import { assertNoLikelySecrets } from "../../security/src/secrets.js";

export type ApprovalDecision = "approved" | "rejected";
export interface ApprovalRecord {
  id: string; owner_id: string; task_id: string | null; action_hash: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: Date; created_at: Date;
}

function canonicalize(value: unknown): string {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") throw new Error("Approval actions must be JSON-serializable");
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalize(record[key])).join(",") + "}";
}
export function hashApprovalAction(action: unknown): string {
  return createHash("sha256").update(canonicalize(action)).digest("hex");
}

export class ApprovalStore {
  readonly #pool: Pool;
  constructor(connectionString: string) {
    if (!connectionString.trim()) throw new Error("DATABASE_URL is required");
    this.#pool = new Pool({ connectionString, max: 3, application_name: "cloudpilot-approvals" });
  }
  async close(): Promise<void> { await this.#pool.end(); }

  async request(input: { ownerId: string; taskId?: string; action: unknown; requestedBy: string; ttlSeconds?: number }): Promise<ApprovalRecord> {
    const ttl = input.ttlSeconds ?? 900;
    if (!Number.isInteger(ttl) || ttl < 30 || ttl > 86400) throw new Error("Approval TTL must be between 30 and 86400 seconds");
    assertNoLikelySecrets(canonicalize(input.action), "Approval action");
    const hash = hashApprovalAction(input.action);
    const result = await this.#pool.query<ApprovalRecord>(
      "INSERT INTO approvals(owner_id,task_id,action_hash,action,requested_by,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6 * interval '1 second')) RETURNING id,owner_id,task_id,action_hash,status,expires_at,created_at",
      [input.ownerId,input.taskId ?? null,hash,JSON.stringify(input.action),input.requestedBy,ttl]
    );
    const approval = result.rows[0];
    if (!approval) throw new Error("Approval request was not persisted");
    return approval;
  }

  async decide(input: { ownerId: string; approvalId: string; decision: ApprovalDecision; decidedBy: string; reason: string }): Promise<ApprovalRecord | null> {
    const result = await this.#pool.query<ApprovalRecord>(
      "UPDATE approvals SET status=CASE WHEN expires_at <= now() THEN 'expired' ELSE $3 END, decided_by=$4, decision_reason=$5, decided_at=now() WHERE id=$1 AND owner_id=$2 AND status='pending' AND decided_at IS NULL RETURNING id,owner_id,task_id,action_hash,status,expires_at,created_at",
      [input.approvalId,input.ownerId,input.decision,input.decidedBy,input.reason]
    );
    return result.rows[0] ?? null;
  }

  async consume(input: { ownerId: string; approvalId: string; action: unknown }): Promise<boolean> {
    const expectedHash = hashApprovalAction(input.action);
    const result = await this.#pool.query(
      "UPDATE approvals SET consumed_at=now() WHERE id=$1 AND owner_id=$2 AND action_hash=$3 AND status='approved' AND consumed_at IS NULL AND expires_at > now() RETURNING id",
      [input.approvalId,input.ownerId,expectedHash]
    );
    return result.rowCount === 1;
  }
}
