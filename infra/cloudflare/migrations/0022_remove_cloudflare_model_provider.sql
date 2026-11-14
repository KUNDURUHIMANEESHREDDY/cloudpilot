-- Retire the legacy Cloudflare-hosted model provider metadata.
-- Cloudflare remains infrastructure-only; external model providers are registered
-- in application code and keep their own provider-specific usage accounting.
DROP INDEX IF EXISTS idx_cloudflare_workers_ai_quota_owner_date;
DROP TABLE IF EXISTS cloudflare_workers_ai_quota_daily;
DROP TABLE IF EXISTS cloudflare_workers_ai_provider_registry;
