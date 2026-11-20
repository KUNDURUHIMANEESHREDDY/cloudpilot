-- Self-evolution lifecycle evidence: observed CI outcome and rollback commits.
-- Applied commits stay immutable so the applied-to-rolled-back history remains auditable.
ALTER TABLE evolution_proposals
  ADD COLUMN IF NOT EXISTS ci_status jsonb,
  ADD COLUMN IF NOT EXISTS rollback_commits jsonb NOT NULL DEFAULT '[]'::jsonb;
