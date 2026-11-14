-- Monthly USD spend ledger for production Anthropic inference.
-- Amounts are integer micro-USD (1 USD = 1,000,000 micro-USD).
CREATE TABLE IF NOT EXISTS inference_spend_monthly (
  usage_month TEXT NOT NULL CHECK (usage_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  provider TEXT NOT NULL,
  requests_reserved INTEGER NOT NULL DEFAULT 0 CHECK (requests_reserved >= 0),
  requests_used INTEGER NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
  cost_reserved_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_reserved_micros >= 0),
  cost_used_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_used_micros >= 0),
  max_requests INTEGER NOT NULL DEFAULT 100 CHECK (max_requests BETWEEN 1 AND 1000),
  max_cost_micros INTEGER NOT NULL DEFAULT 5000000 CHECK (max_cost_micros BETWEEN 10000 AND 25000000),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (usage_month, provider)
);

CREATE INDEX IF NOT EXISTS idx_inference_spend_monthly_status
  ON inference_spend_monthly(status, usage_month);
