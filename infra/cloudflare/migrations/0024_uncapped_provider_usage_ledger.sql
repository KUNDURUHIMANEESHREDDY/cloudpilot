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
      AND events.provider = spend.provider
  ),0),0),
  0,
  spend.cost_used_micros,
  spend.updated_at
FROM inference_spend_monthly AS spend
WHERE spend.requests_used > 0 OR spend.cost_used_micros > 0;
