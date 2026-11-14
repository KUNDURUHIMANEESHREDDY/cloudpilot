-- Cloudflare Workers AI is registered disabled until an owner verifies Workers Free.
-- Paid Workers plans are intentionally rejected: usage beyond the 10,000 neuron/day
-- allocation is billable. Do not flip these values without a fresh plan check.
CREATE TABLE IF NOT EXISTS cloudflare_workers_ai_provider_registry (
  provider TEXT PRIMARY KEY CHECK (provider='cloudflare-workers-ai'),
  model_id TEXT NOT NULL CHECK (model_id='@cf/zai-org/glm-4.7-flash'),
  allowed_environment TEXT NOT NULL DEFAULT 'production' CHECK (allowed_environment='production'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  billing_plan TEXT NOT NULL DEFAULT 'unverified' CHECK (billing_plan IN ('unverified','workers_free')),
  entitlement_status TEXT NOT NULL DEFAULT 'unverified' CHECK (entitlement_status IN ('unverified','workers_free_verified')),
  max_daily_neurons INTEGER NOT NULL DEFAULT 8000 CHECK (max_daily_neurons BETWEEN 1 AND 8000),
  max_requests_per_day INTEGER NOT NULL DEFAULT 100 CHECK (max_requests_per_day BETWEEN 1 AND 100),
  max_cost_microunits INTEGER NOT NULL DEFAULT 0 CHECK (max_cost_microunits=0),
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO cloudflare_workers_ai_provider_registry (
  provider,model_id,allowed_environment,enabled,billing_plan,entitlement_status,
  max_daily_neurons,max_requests_per_day,max_cost_microunits,verified_at,created_at,updated_at
) VALUES (
  'cloudflare-workers-ai','@cf/zai-org/glm-4.7-flash','production',0,
  'unverified','unverified',8000,100,0,NULL,datetime('now'),datetime('now')
);

CREATE TABLE IF NOT EXISTS cloudflare_workers_ai_quota_daily (
  quota_date TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  requests_reserved INTEGER NOT NULL DEFAULT 0 CHECK (requests_reserved>=0),
  requests_used INTEGER NOT NULL DEFAULT 0 CHECK (requests_used>=0),
  neurons_reserved INTEGER NOT NULL DEFAULT 0 CHECK (neurons_reserved>=0),
  neurons_used INTEGER NOT NULL DEFAULT 0 CHECK (neurons_used>=0),
  max_requests INTEGER NOT NULL CHECK (max_requests BETWEEN 1 AND 100),
  max_neurons INTEGER NOT NULL CHECK (max_neurons BETWEEN 1 AND 8000),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','exhausted')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (quota_date,owner_id)
);
CREATE INDEX IF NOT EXISTS idx_cloudflare_workers_ai_quota_owner_date
  ON cloudflare_workers_ai_quota_daily(owner_id,quota_date);
