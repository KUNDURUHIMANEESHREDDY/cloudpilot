-- Durable metadata for isolated, resumable Cloudflare Container coding workspaces.
-- Credentials and repository contents never enter this ledger.
CREATE TABLE IF NOT EXISTS coding_sessions (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  owner_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main' CHECK(branch='main'),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','failed','cancelled')),
  base_sha TEXT,
  last_commit_sha TEXT,
  snapshot_count INTEGER NOT NULL DEFAULT 0 CHECK(snapshot_count>=0),
  snapshot_saved_at TEXT,
  push_authorized_until TEXT,
  push_approval_id TEXT,
  push_action_hash TEXT,
  push_step_id TEXT,
  push_commit_sha TEXT CHECK(push_commit_sha IS NULL OR length(push_commit_sha)=40),
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(push_action_hash IS NULL OR length(push_action_hash)=64)
);
CREATE INDEX IF NOT EXISTS idx_coding_sessions_owner_status
  ON coding_sessions(owner_id,status,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_coding_sessions_push_permit
  ON coding_sessions(push_authorized_until,push_approval_id);
