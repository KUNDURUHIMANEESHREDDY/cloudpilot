import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cloudflareDir = resolve(here, "..");
const migrationsDir = resolve(cloudflareDir, "migrations");
const staging = readFileSync(resolve(cloudflareDir, "wrangler.staging.toml"), "utf8");
const production = readFileSync(resolve(cloudflareDir, "wrangler.toml"), "utf8");
const local = readFileSync(resolve(cloudflareDir, "wrangler.local.toml"), "utf8");
const devVarsExample = readFileSync(resolve(cloudflareDir, ".dev.vars.example"), "utf8");
const gitignore = readFileSync(resolve(cloudflareDir, "../../.gitignore"), "utf8");
const productionWorkflow = readFileSync(resolve(cloudflareDir, "../../.github/workflows/deploy-production.yml"), "utf8");

function scalar(config, key) {
  const match = config.match(new RegExp("^" + key + "\\s*=\\s*\"([^\"]+)\"\\s*$", "m"));
  assert.ok(match, "missing TOML scalar: " + key);
  return match[1];
}

test("local inference runtime is isolated from every remote environment and keeps secrets ignored", () => {
  assert.equal(scalar(local, "name"), "cloudpilot-edge-local");
  assert.equal(scalar(local, "CLOUDPILOT_ENV"), "development");
  assert.equal(scalar(local, "database_name"), "cloudpilot-local");
  assert.equal(scalar(local, "database_id"), "00000000-0000-0000-0000-000000000001");
  assert.equal(scalar(local, "CLOUDPILOT_AGENT_EXECUTION_ENABLED"), "true");
  assert.equal(scalar(local, "CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED"), "true");
  assert.equal(scalar(local, "NVIDIA_NIM_PLANNING_ENABLED"), "true");
  assert.equal(scalar(local, "NVIDIA_NIM_EXECUTION_ENABLED"), "true");
  assert.doesNotMatch(local, /35047d34-b8f4-4a2a-9321-fb5b5e48e409|e7292f55-c90e-4d34-8b77-c97c3e5ec15a|cloudpilot-events-staging/);
  assert.match(local, /cloudpilot-events-local/);
  assert.match(devVarsExample, /NVIDIA_NIM_API_KEY=replace_with_your_build_nvidia_api_key/);
  assert.match(devVarsExample, /NVIDIA_NIM_ACCESS_VERIFIED_AT=$/m);
  assert.doesNotMatch(devVarsExample, /sk-[A-Za-z0-9]{12,}|nvapi-[A-Za-z0-9_-]{12,}/);
  assert.match(gitignore, /^\.dev\.vars\*/m);
  assert.match(gitignore, /^!\.dev\.vars\.example$/m);
});

test("staging Worker is isolated from production D1 and queues", () => {
  assert.equal(scalar(staging, "name"), "cloudpilot-edge-staging");
  assert.equal(scalar(staging, "main"), "src/index.mjs");
  assert.equal(scalar(staging, "database_name"), "cloudpilot-staging");
  assert.equal(scalar(staging, "database_id"), "e7292f55-c90e-4d34-8b77-c97c3e5ec15a");
  assert.equal(scalar(staging, "migrations_dir"), "migrations");
  assert.equal(scalar(staging, "MEM0_ENABLED"), "false");
  assert.equal(scalar(staging, "CLOUDPILOT_ENV"), "staging");
  assert.equal(scalar(staging, "CLOUDPILOT_PLANNER_MODE"), "d1-native");
  assert.equal(scalar(staging, "CLOUDPILOT_D1_DATABASE_ID"), "e7292f55-c90e-4d34-8b77-c97c3e5ec15a");
  assert.equal(scalar(staging, "CLOUDPILOT_STAGING_BASE_URL"), "https://cloudpilot-edge-staging.himaneeshreddyk.workers.dev");
  assert.equal(scalar(staging, "CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED"), "false");
  assert.equal(scalar(staging, "NVIDIA_NIM_PLANNING_ENABLED"), "false");
  assert.equal(scalar(staging, "CLOUDPILOT_AGENT_EXECUTION_ENABLED"), "false");
  assert.equal(scalar(staging, "NVIDIA_NIM_EXECUTION_ENABLED"), "false");
  assert.doesNotMatch(staging, /NVIDIA_NIM_ACCESS_VERIFIED_AT/);

  const queueNames = [
    ...staging.matchAll(/^queue = "([^"]+)"$/gm),
  ].map((match) => match[1]).filter((name) => name !== "cloudpilot-events-staging");
  const configuredQueues = [
    ...staging.matchAll(/^queue = "([^"]+)"$/gm),
  ].map((match) => match[1]);
  assert.deepEqual(configuredQueues, ["cloudpilot-events-staging", "cloudpilot-events-staging"]);
  assert.match(staging, /dead_letter_queue = "cloudpilot-events-dlq-staging"/);
  assert.ok(!queueNames.includes("cloudpilot-events-dlq-staging"));
  assert.ok(!staging.includes("35047d34-b8f4-4a2a-9321-fb5b5e48e409"), "staging must not bind the production D1 database");
  assert.ok(!staging.includes('queue = "cloudpilot-events"'), "staging must not publish to the production queue");
  assert.ok(!staging.includes('queue = "cloudpilot-events-dlq"'), "staging must not use the production dead-letter queue");
  assert.doesNotMatch(staging, /^\s*\[ai\]\s*$/m, "staging must not configure an inference binding");
  assert.match(productionWorkflow, /^on:\s*\n(?:\s*#.*\n)*\s*workflow_dispatch:/m, "production deployment is manual-only");
  assert.doesNotMatch(productionWorkflow, /^\s{2}push:/m);
  assert.doesNotMatch(productionWorkflow, /github\.event_name == 'push'/);
  assert.equal((productionWorkflow.match(/github\.event_name == 'workflow_dispatch' && inputs\.confirm_production == 'DEPLOY'/g) || []).length, 2);
  assert.match(productionWorkflow, /environment:\s*\n      name: cloudpilot-production/);
  assert.doesNotMatch(productionWorkflow, /CLOUDFLARE_STAGING_BASE_URL|cloudpilot-edge-staging/);
  assert.doesNotMatch(staging, /MEM0_API_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET|CLOUDPILOT_GITHUB_TOKEN|CLOUDPILOT_PIPELINE_(?:API_TOKEN|APPROVAL_TOKEN)\s*=/, "staging secrets must be supplied out of band");
  assert.match(staging, /Cloudflare Free.*owner-attested|owner-attested.*Cloudflare Free/i);
  assert.match(staging, /billing.*not.*API-verified|API-verified.*billing/i);
});

test("production Worker remains bound only to its production D1 and queues", () => {
  assert.equal(scalar(production, "name"), "cloudpilot-edge");
  assert.equal(scalar(production, "MEM0_ENABLED"), "true", "production Mem0 synchronization is intentionally enabled after the live outbox-to-provider acceptance test");
  assert.equal(scalar(production, "database_name"), "cloudpilot");
  assert.equal(scalar(production, "database_id"), "35047d34-b8f4-4a2a-9321-fb5b5e48e409");
  assert.equal(scalar(production, "CLOUDPILOT_AGENT_EXECUTION_ENABLED"), "true", "owner-requested agent execution switch stays on");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED"), "true");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_PLANNING_ENABLED"), "true");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_EXECUTION_ENABLED"), "true");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_CHAT_ENABLED"), "true");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_PROVIDER"), "anthropic");
  assert.equal(scalar(production, "CLOUDPILOT_MODEL_ID"), "claude-sonnet-5-5");
  assert.equal(scalar(production, "ANTHROPIC_MODEL_ID"), "claude-sonnet-5-5");
  assert.equal(scalar(production, "ANTHROPIC_MAX_INPUT_BYTES"), "16000");
  assert.equal(scalar(production, "ANTHROPIC_MAX_OUTPUT_TOKENS"), "4096");
  assert.equal(scalar(production, "ANTHROPIC_TIMEOUT_MS"), "30000");
  assert.doesNotMatch(production, /ANTHROPIC_MAX_REQUESTS_PER_DAY|ANTHROPIC_MAX_TOKENS_PER_DAY|ANTHROPIC_MAX_MONTHLY_COST_CENTS|ANTHROPIC_MAX_REQUESTS_PER_MONTH/);
  assert.doesNotMatch(production, /NVIDIA_NIM_MAX_REQUESTS_PER_DAY|NVIDIA_NIM_MAX_TOKENS_PER_DAY/);
  assert.doesNotMatch(production, /ANTHROPIC_API_KEY|ANTHROPIC_BILLING_AND_TERMS_ATTESTED/, "provider credentials and enrollment attestation must remain Worker secrets");
  assert.equal(scalar(production, "NVIDIA_NIM_PLANNING_ENABLED"), "true");
  assert.equal(scalar(production, "NVIDIA_NIM_EXECUTION_ENABLED"), "true", "the switch stays on, but Developer Program preview inference remains blocked in production");
  const configuredQueues = [...production.matchAll(/^queue = "([^"]+)"$/gm)].map((match) => match[1]);
  assert.deepEqual(configuredQueues, ["cloudpilot-events", "cloudpilot-events"]);
  assert.match(production, /dead_letter_queue = "cloudpilot-events-dlq"/);
  assert.doesNotMatch(production, /cloudpilot-staging|e7292f55-c90e-4d34-8b77-c97c3e5ec15a/);
});

test("staging migration directory contains the complete reviewed sequence", () => {
  const files = readdirSync(migrationsDir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  assert.deepEqual(files, [
    "0001_initial.sql",
    "0002_telegram_reply_outbox.sql",
    "0003_task_inbox.sql",
    "0004_task_run_ledger.sql",
    "0005_execution_plans_and_inference_quota.sql",
    "0006_pipeline_bridge.sql",
    "0007_task_lifecycle_states.sql",
    "0008_orchestrator_memory_recovery.sql",
    "0009_d1_native_approvals.sql",
    "0010_orchestrator_step_runs.sql",
    "0011_orchestrator_step_approvals.sql",
    "0012_telegram_business_message_outbox.sql",
    "0013_memory_lifecycle.sql",
    "0014_nvidia_runtime_control.sql",
    "0015_orchestrator_step_evidence.sql",
    "0016_model_registry_and_task_routing.sql",
    "0017_telegram_outbox_delivery_leases.sql",
    "0018_model_runtime_usage.sql",
    "0019_nvidia_provider_registry.sql",
    "0020_remove_zero_cost_constraints.sql",
    "0021_cloudflare_workers_ai_provider.sql",
    "0022_remove_cloudflare_model_provider.sql",
    "0023_anthropic_spend_budget.sql",
    "0024_uncapped_provider_usage_ledger.sql",
    "0025_control_plane_telegram_sessions.sql",
    "0026_coding_sessions.sql",
    "0027_whatsapp_reply_outbox.sql",
  ]);
  const runtimeControl = readFileSync(resolve(migrationsDir, "0014_nvidia_runtime_control.sql"), "utf8");
  assert.match(runtimeControl, /CREATE TABLE IF NOT EXISTS nvidia_runtime_control/);
  assert.match(runtimeControl, /enabled INTEGER NOT NULL DEFAULT 0 CHECK \(enabled IN \(0, 1\)\)/);
  const stepEvidence = readFileSync(resolve(migrationsDir, "0015_orchestrator_step_evidence.sql"), "utf8");
  assert.match(stepEvidence, /ALTER TABLE orchestrator_step_runs/);
  assert.match(stepEvidence, /evaluation_json TEXT\s+CHECK \(evaluation_json IS NULL OR json_valid\(evaluation_json\)\)/);
});

test("staging and production Workers persist logs and traces for failure investigation", () => {
  for (const [name, config] of [["staging", staging], ["production", production]]) {
    assert.match(config, /^\[observability\]\s*\nenabled = true\s*\nhead_sampling_rate = 1\.0/m, name + " Worker observability must be enabled and fully sampled");
    assert.match(config, /^\[observability\.logs\]\s*\nenabled = true\s*\nhead_sampling_rate = 1\.0\s*\npersist = true\s*\ninvocation_logs = true/m, name + " Worker logs must be persisted");
    assert.match(config, /^\[observability\.traces\]\s*\nenabled = true\s*\nhead_sampling_rate = 1\.0\s*\npersist = true/m, name + " Worker traces must be persisted");
  }
});
