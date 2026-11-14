-- Remove legacy INR 0-only columns and CHECK constraints.
-- Request/token usage guardrails remain independent of provider billing.
PRAGMA foreign_keys=OFF;
CREATE TABLE inference_quota_daily_new (
 quota_date TEXT NOT NULL, provider TEXT NOT NULL,
 requests_reserved INTEGER NOT NULL DEFAULT 0 CHECK(requests_reserved >= 0),
 requests_used INTEGER NOT NULL DEFAULT 0 CHECK(requests_used >= 0),
 tokens_reserved INTEGER NOT NULL DEFAULT 0 CHECK(tokens_reserved >= 0),
 tokens_used INTEGER NOT NULL DEFAULT 0 CHECK(tokens_used >= 0),
 max_requests INTEGER NOT NULL DEFAULT 10 CHECK(max_requests >= 0),
 max_tokens INTEGER NOT NULL DEFAULT 10000 CHECK(max_tokens >= 0),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
 updated_at TEXT NOT NULL, PRIMARY KEY(quota_date, provider),
 CHECK(requests_reserved + requests_used <= max_requests),
 CHECK(tokens_reserved + tokens_used <= max_tokens)
);
INSERT INTO inference_quota_daily_new (quota_date,provider,requests_reserved,requests_used,tokens_reserved,tokens_used,max_requests,max_tokens,status,updated_at)
SELECT quota_date,provider,requests_reserved,requests_used,tokens_reserved,tokens_used,max_requests,max_tokens,status,updated_at FROM inference_quota_daily;
DROP TABLE inference_quota_daily;
ALTER TABLE inference_quota_daily_new RENAME TO inference_quota_daily;
CREATE INDEX IF NOT EXISTS idx_inference_quota_status_date ON inference_quota_daily(status,quota_date);
CREATE TABLE nvidia_provider_registry_new (
 id TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider='nvidia-nim'),
 endpoint TEXT NOT NULL CHECK(endpoint='https://integrate.api.nvidia.com'),
 model_id TEXT NOT NULL CHECK(model_id='stepfun-ai/step-5-preview'),
 credential_binding TEXT NOT NULL CHECK(credential_binding='NVIDIA_NIM_API_KEY'),
 allowed_environment TEXT NOT NULL DEFAULT 'development' CHECK(allowed_environment='development'),
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 production_eligible INTEGER NOT NULL DEFAULT 0 CHECK(production_eligible=0),
 entitlement_status TEXT NOT NULL DEFAULT 'unverified' CHECK(entitlement_status IN ('unverified','developer_preview_verified')),
 max_requests_per_day INTEGER NOT NULL DEFAULT 10 CHECK(max_requests_per_day BETWEEN 1 AND 1000),
 max_tokens_per_day INTEGER NOT NULL DEFAULT 20000 CHECK(max_tokens_per_day BETWEEN 1 AND 1000000),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(provider,model_id)
);
INSERT INTO nvidia_provider_registry_new (id,provider,endpoint,model_id,credential_binding,allowed_environment,enabled,production_eligible,entitlement_status,max_requests_per_day,max_tokens_per_day,created_at,updated_at)
SELECT id,provider,endpoint,model_id,credential_binding,allowed_environment,enabled,production_eligible,entitlement_status,max_requests_per_day,max_tokens_per_day,created_at,updated_at FROM nvidia_provider_registry;
DROP TABLE nvidia_provider_registry;
ALTER TABLE nvidia_provider_registry_new RENAME TO nvidia_provider_registry;
CREATE INDEX IF NOT EXISTS idx_nvidia_provider_registry_enabled ON nvidia_provider_registry(enabled,allowed_environment);
PRAGMA foreign_keys=ON;
