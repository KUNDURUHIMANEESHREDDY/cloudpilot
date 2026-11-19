import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const release = readFileSync(new URL("../../../.github/workflows/deploy-production.yml", import.meta.url), "utf8");
const readiness = readFileSync(new URL("../../../.github/workflows/production-readiness.yml", import.meta.url), "utf8");

test("production autonomy switches stay ON while provider eligibility remains an independent gate", () => {
  assert.match(config, /CLOUDPILOT_ENV\s*=\s*"production"/);
  assert.match(config, /CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED\s*=\s*"true"/);
  assert.match(config, /CLOUDPILOT_MODEL_PLANNING_ENABLED\s*=\s*"true"/);
  assert.match(config, /NVIDIA_NIM_PLANNING_ENABLED\s*=\s*"true"/);
  assert.match(config, /CLOUDPILOT_AGENT_EXECUTION_ENABLED\s*=\s*"true"/);
  assert.match(config, /CLOUDPILOT_MODEL_EXECUTION_ENABLED\s*=\s*"true"/);
  assert.match(config, /CLOUDPILOT_MODEL_CHAT_ENABLED\s*=\s*"true"/);
  assert.match(config, /NVIDIA_NIM_EXECUTION_ENABLED\s*=\s*"true"/);
  assert.doesNotMatch(config, /NVIDIA_NIM_ACCESS_VERIFIED_AT/, "development-only entitlement attestation must never be copied into production");
  assert.match(config, /NVIDIA_NIM_MODEL\s*=\s*"stepfun-ai\/step-5-preview"/);
  assert.match(config, /NVIDIA_NIM_FALLBACK_MODELS\s*=\s*""/);
  assert.match(config, /preview remains non-production-eligible/i);
  assert.match(config, /CLOUDPILOT_MODEL_PROVIDER\s*=\s*"anthropic"/);
  assert.match(config, /CLOUDPILOT_MODEL_ID\s*=\s*"claude-sonnet-5-5"/);
  assert.match(config, /ANTHROPIC_MODEL_ID\s*=\s*"claude-sonnet-5-5"/);
  assert.doesNotMatch(config, /ANTHROPIC_MAX_(?:MONTHLY_COST_CENTS|REQUESTS_PER_DAY|TOKENS_PER_DAY|REQUESTS_PER_MONTH)/);
  assert.doesNotMatch(config, /NVIDIA_NIM_MAX_(?:REQUESTS_PER_DAY|TOKENS_PER_DAY)/);
  assert.doesNotMatch(config, /ANTHROPIC_API_KEY|ANTHROPIC_BILLING_AND_TERMS_ATTESTED/,
    "Anthropic API credentials and commercial enrollment attestation must remain out-of-band Worker secrets");
});

test("production release gate is independent of staging and requires enabled execution flags", () => {
  assert.doesNotMatch(release, /CLOUDFLARE_STAGING_BASE_URL|Require successful isolated staging acceptance|cloudpilot-edge-staging/);
  assert.match(release, /Enforce production-only resources and persistent autonomy switches/);
  assert.match(release, /NVIDIA_NIM_PLANNING_ENABLED/);
  assert.match(release, /CLOUDPILOT_AGENT_EXECUTION_ENABLED/);
  assert.match(release, /NVIDIA_NIM_EXECUTION_ENABLED/);
  assert.ok(release.includes(String.raw`CLOUDPILOT_MODEL_PROVIDER\s*=\s*"anthropic"`));
  assert.ok(release.includes(String.raw`CLOUDPILOT_MODEL_ID\s*=\s*"claude-sonnet-5-5"`));
  assert.doesNotMatch(release, /ANTHROPIC_MAX_(?:MONTHLY_COST_CENTS|REQUESTS_PER_DAY|REQUESTS_PER_MONTH)/);
});

test("production readiness requires the persistent runtime, planning, chat and execution switches", () => {
  assert.match(readiness, /persistent autonomy switches/);
  assert.match(readiness, /CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /CLOUDPILOT_MODEL_PLANNING_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /CLOUDPILOT_MODEL_EXECUTION_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /CLOUDPILOT_MODEL_CHAT_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /CLOUDPILOT_AGENT_EXECUTION_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /NVIDIA_NIM_EXECUTION_ENABLED\\s\*=\\s\*"true"/);
  assert.match(readiness, /inference\.runtime_enabled -ne \$true/);
  assert.match(readiness, /inference\.planning_enabled -ne \$true/);
  assert.match(readiness, /inference\.execution_enabled -ne \$true/);
  assert.match(readiness, /inference\.chat_enabled -ne \$true/);
  assert.ok(readiness.includes(String.raw`CLOUDPILOT_MODEL_PROVIDER\s*=\s*"anthropic"`));
  assert.ok(readiness.includes(String.raw`CLOUDPILOT_MODEL_ID\s*=\s*"claude-sonnet-5-5"`));
  assert.match(readiness, /ready\.inference\.provider -ne "anthropic"/);
  assert.match(readiness, /ready\.inference\.model_id -ne "claude-sonnet-5-5"/);
});

test("production release isolates D1 migration and Worker deployment credentials", () => {
  assert.match(release, /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/);
  assert.match(release, /CLOUDFLARE_WORKERS_DEPLOY_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_WORKERS_DEPLOY_TOKEN\s*\}\}/);
  assert.match(release, /Deploy the preflighted production Worker version[\s\S]*?CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_WORKERS_DEPLOY_TOKEN\s*\}\}/);
});

test("production Worker upload permission is verified before D1 migrations and the exact uploaded version is deployed", () => {
  const upload = release.indexOf("Upload production Worker version as a permission preflight");
  const migration = release.indexOf("Apply reviewed migrations to production D1");
  const deploy = release.indexOf("Deploy the preflighted production Worker version");
  assert.ok(upload >= 0 && migration > upload && deploy > migration, "upload preflight must run before migration and deployment");
  assert.match(release, /wrangler versions upload/);
  assert.match(release, /Workers Scripts > Write/);
  assert.match(release, /\$ErrorActionPreference = "Continue"/);
  assert.match(release, /\$uploadExitCode = \$LASTEXITCODE/);
  assert.match(release, /wrangler versions deploy "\$\(\$env:CLOUDPILOT_VERSION_ID\)@100%"/);
});

test("production deployment is manual-only and requires typed main-branch confirmation", () => {
  assert.match(release, /^on:\s*\n(?:\s*#.*\n)*\s*workflow_dispatch:/m);
  assert.doesNotMatch(release, /^\s{2}push:/m);
  assert.equal((release.match(/github\.event_name == 'push'/g) || []).length, 0);
  assert.equal((release.match(/github\.event_name == 'workflow_dispatch'/g) || []).length, 2);
  assert.equal((release.match(/inputs\.confirm_production == 'DEPLOY'/g) || []).length, 2);
  assert.match(release, /environment:\s*\n      name: cloudpilot-production/);
});
