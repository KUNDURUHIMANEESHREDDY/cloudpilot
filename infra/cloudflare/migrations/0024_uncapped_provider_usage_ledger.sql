-- Uncapped provider usage ledger. It records measured usage but does not
-- impose monthly spend, monthly request, daily request, or daily token ceilings.
CREATE TABLE IF NOT EXISTS inference_usage_events (
  event_id TEXT PRIMARY KEY,
  usage_date TEXT NOT NULL,
  usage_month TEXT NOT NULL CHECK (usage_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  provider TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1 CHECK (request_count >= 0),
  token_count INTEGER NOT NULL DEFAULT 0 CHECK (token_count >= 0),
  cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inference_usage_events_daily
  ON inference_usage_events(usage_date, provider);
CREATE INDEX IF NOT EXISTS idx_inference_usage_events_monthly
  ON inference_usage_events(usage_month, provider);

-- Preserve historical confirmed usage while moving away from quota tables.
INSERT OR IGNORE INTO inference_usage_events
  (event_id,usage_date,usage_month,provider,request_count,token_count,cost_micros,recorded_at)
SELECT
  'legacy-daily:' || quota_date || ':' || provider,
  quota_date,
  substr(quota_date,1,7),
  provider,
  requests_used,
  tokens_used,
  0,
  updated_at
FROM inference_quota_daily
WHERE requests_used > 0 OR tokens_used > 0;

-- Carry historical billed spend and only request counts not already present in
-- daily events. Outstanding reservations are not counted as billed usage.
INSERT OR IGNORE INTO inference_usage_events
  (event_id,usage_date,usage_month,provider,request_count,token_count,cost_micros,recorded_at)
SELECT
  'legacy-monthly:' || spend.usage_month || ':' || spend.provider,
  spend.usage_month || '-01',
  spend.usage_month,
  spend.provider,
  MAX(spend.requests_used - COALESCE((
    SELECT SUM(events.request_count)
    FROM inference_usage_events AS events
    WHERE events.usage_month = spend.usage_month
      AND (
        events.provider = spend.provider
        OR substr(events.provider,1,length(spend.provider)+1) = spend.provider || ':'
      )
  ),0),0),
  0,
  spend.cost_used_micros,
  spend.updated_at
FROM inference_spend_monthly AS spend
WHERE spend.requests_used > 0 OR spend.cost_used_micros > 0;


-- Retire the old hard-ceiling tables after their confirmed usage is copied.
-- No active provider adapter or status endpoint reads these quota tables.
DROP TABLE inference_quota_daily;
DROP TABLE inference_spend_monthly;

-- Remove the obsolete NVIDIA registry quota columns as well. The registry still
-- records provider identity, endpoint, credential binding and entitlement state.
CREATE TABLE nvidia_provider_registry_unbounded (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'nvidia-nim'),
  endpoint TEXT NOT NULL CHECK (endpoint = 'https://integrate.api.nvidia.com'),
  model_id TEXT NOT NULL CHECK (model_id = 'stepfun-ai/step-5-preview'),
  credential_binding TEXT NOT NULL CHECK (credential_binding = 'NVIDIA_NIM_API_KEY'),
  allowed_environment TEXT NOT NULL DEFAULT 'development' CHECK (allowed_environment = 'development'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  production_eligible INTEGER NOT NULL DEFAULT 0 CHECK (production_eligible = 0),
  entitlement_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (entitlement_status IN ('unverified', 'developer_preview_verified')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, model_id)
);

INSERT INTO nvidia_provider_registry_unbounded
  (id,provider,endpoint,model_id,credential_binding,allowed_environment,enabled,
   production_eligible,entitlement_status,created_at,updated_at)
SELECT
  id,provider,endpoint,model_id,credential_binding,allowed_environment,enabled,
  production_eligible,entitlement_status,created_at,updated_at
FROM nvidia_provider_registry;

DROP TABLE nvidia_provider_registry;
ALTER TABLE nvidia_provider_registry_unbounded RENAME TO nvidia_provider_registry;
CREATE INDEX idx_nvidia_provider_registry_enabled
  ON nvidia_provider_registry(enabled, allowed_environment);
