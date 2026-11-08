import { createHash } from "node:crypto";
import { Pool } from "pg";
import { assertNoLikelySecrets } from "../../security/src/secrets.js";

export interface MemoryInput {
  ownerId: string; projectId?: string; content: string;
  sourceType: string; sourceRef?: string;
  sensitivity?: "public" | "internal" | "confidential";
  retentionUntil?: Date;
}
export interface MemoryRecord {
  id: string; project_id: string | null; content: string;
  source_type: string; source_ref: string | null; sensitivity: string;
  created_at: Date;
}

export class MemoryStore {
  readonly #pool: Pool;
  constructor(connectionString: string) {
    if (!connectionString.trim()) throw new Error("DATABASE_URL is required");
    this.#pool = new Pool({ connectionString, max: 3, application_name: "cloudpilot-memory" });
  }
  async close(): Promise<void> { await this.#pool.end(); }

  async add(input: MemoryInput): Promise<MemoryRecord> {
    if (!input.content.trim()) throw new Error("Memory content cannot be empty");
    if (!input.sourceType.trim()) throw new Error("Memory sourceType is required");
    assertNoLikelySecrets(input.content, "Memory content");
    const hash = createHash("sha256").update(input.content).digest("hex");
    const result = await this.#pool.query<MemoryRecord>(
      "INSERT INTO memory_items(owner_id,project_id,content,content_hash,source_type,source_ref,sensitivity,retention_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,content_hash) DO UPDATE SET content=EXCLUDED.content RETURNING id,project_id,content,source_type,source_ref,sensitivity,created_at",
      [input.ownerId,input.projectId ?? null,input.content,hash,input.sourceType,input.sourceRef ?? null,input.sensitivity ?? "internal",input.retentionUntil ?? null]
    );
    const item = result.rows[0];
    if (!item) throw new Error("Memory item was not persisted");
    return item;
  }

  async search(ownerId: string, query: string, limit = 10, projectId?: string): Promise<MemoryRecord[]> {
    if (!query.trim()) return [];
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Memory search limit must be between 1 and 50");
    const result = await this.#pool.query<MemoryRecord>(
      "SELECT id,project_id,content,source_type,source_ref,sensitivity,created_at FROM memory_items WHERE owner_id=$1 AND (retention_until IS NULL OR retention_until > now()) AND ($4::text IS NULL OR project_id=$4) AND to_tsvector('simple',content) @@ websearch_to_tsquery('simple',$2) ORDER BY ts_rank(to_tsvector('simple',content),websearch_to_tsquery('simple',$2)) DESC, created_at DESC LIMIT $3",
      [ownerId,query,limit,projectId ?? null]
    );
    return result.rows;
  }

  async delete(ownerId: string, memoryId: string): Promise<boolean> {
    const result = await this.#pool.query("DELETE FROM memory_items WHERE owner_id=$1 AND id=$2 RETURNING id", [ownerId,memoryId]);
    return result.rowCount === 1;
  }

  async purgeExpired(): Promise<number> {
    const result = await this.#pool.query("DELETE FROM memory_items WHERE retention_until IS NOT NULL AND retention_until <= now()");
    return result.rowCount ?? 0;
  }
}
