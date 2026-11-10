import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const release = readFileSync(new URL("../../../.github/workflows/deploy-production.yml", import.meta.url), "utf8");

test("production config enables planning and agent execution with approval gates", () => {
  assert.match(config, /CLOUDPILOT_ENV\s*=\s*"production"/);
  assert.match(config, /CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED\s*=\s*"true"/);
  assert.match(config, /NVIDIA_NIM_PLANNING_ENABLED\s*=\s*"true"/);
  assert.match(config, /CLOUDPILOT_AGENT_EXECUTION_ENABLED\s*=\s*"true"/);
  assert.match(config, /NVIDIA_NIM_EXECUTION_ENABLED\s*=\s*"true"/);
  assert.match(config, /NVIDIA_NIM_FREE_TIER_VERIFIED_AT\s*=\s*"[^"]+"/);
});

test("production release gate is independent of staging and enforces enabled planning and execution", () => {
  assert.doesNotMatch(release, /CLOUDFLARE_STAGING_BASE_URL|Require successful isolated staging acceptance|cloudpilot-edge-staging/);
  assert.match(release, /Enforce production-only, NVIDIA planning and execution release configuration/);
  assert.match(release, /NVIDIA_NIM_PLANNING_ENABLED/);
  assert.match(release, /CLOUDPILOT_AGENT_EXECUTION_ENABLED/);
  assert.match(release, /NVIDIA_NIM_EXECUTION_ENABLED/);
});
