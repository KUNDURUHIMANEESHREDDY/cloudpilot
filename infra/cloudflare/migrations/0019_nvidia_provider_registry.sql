-- Cloudflare edge provider registry. This records only non-secret metadata;
-- the API key remains in the NVIDIA_NIM_API_KEY Worker secret binding.
CREATE TABLE IF NOT EXISTS nvidia_provider_registry (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'nvidia-nim'),
  endpoint TEXT NOT NULL CHECK (endpoint = 'https://integrate.api.nvidia.com'),
  model_id TEXT NOT NULL CHECK (model_id = 'stepfun-ai/step-5-preview'),
  credential_binding TEXT NOT NULL CHECK (credential_binding = 'NVIDIA_NIM_API_KEY'),
  allowed_environment TEXT NOT NULL DEFAULT 'development'
    CHECK (allowed_environment = 'development'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  production_eligible INTEGER NOT NULL DEFAULT 0 CHECK (production_eligible = 0),
  entitlement_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (entitlement_status IN ('unverified', 'developer_preview_verified')),
  max_requests_per_day INTEGER NOT NULL DEFAULT 10
    CHECK (max_requests_per_day BETWEEN 1 AND 1000),
  max_tokens_per_day INTEGER NOT NULL DEFAULT 20000
    CHECK (max_tokens_per_day BETWEEN 1 AND 1000000),
  max_cost_microunits INTEGER NOT NULL DEFAULT 0 CHECK (max_cost_microunits = 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, model_id)
);

CREATE INDEX IF NOT EXISTS idx_nvidia_provider_registry_enabled
  ON nvidia_provider_registry(enabled, allowed_environment);

-- Register the single approved model as disabled and development-only by default.
-- No key material, entitlement assertion, or production permission is created here.
INSERT OR IGNORE INTO nvidia_provider_registry (
  id, provider, endpoint, model_id, credential_binding, allowed_environment,
  enabled, production_eligible, entitlement_status, max_requests_per_day,
  max_tokens_per_day, max_cost_microunits, created_at, updated_at
) VALUES (
  'nvidia-nim-step-5-preview',
  'nvidia-nim',
  'https://integrate.api.nvidia.com',
  'stepfun-ai/step-5-preview',
  'NVIDIA_NIM_API_KEY',
  'development',
  0,
  0,
  'unverified',
  10,
  20000,
  0,
  datetime('now'),
  datetime('now')
);
