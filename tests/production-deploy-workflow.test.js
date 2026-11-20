import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(resolve(ROOT, ".github", "workflows", "deploy-production.yml"), "utf8");

test("production deployment is manual-only and requires explicit main-branch authorization", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /default: "STOP"/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && inputs\.confirm_production == 'DEPLOY'/);
  assert.doesNotMatch(workflow, /^\s*push:/m);
  assert.doesNotMatch(workflow, /github\.event_name == 'push'/);
  assert.match(workflow, /name: cloudpilot-production/);
  assert.match(workflow, /versions upload/);
  assert.match(workflow, /versions deploy/);
  assert.match(workflow, /CLOUDFLARE_PRODUCTION_BASE_URL/);
  assert.ok(workflow.includes("WRANGLER_DOCKER_BIN"));
  assert.ok(workflow.toLowerCase().includes("docker.exe"));
  assert.ok(workflow.includes("DOCKER_HOST: 'npipe:////./pipe/docker_engine'"));
  assert.match(workflow, /Worker version upload preflight failed/);
  assert.doesNotMatch(workflow, /CLOUDFLARE_STAGING_BASE_URL|cloudpilot-edge-staging/);
});

test("production deployment keeps CI, credential and runtime safety gates", () => {
  for (const required of [
    "pnpm test",
    "pnpm test:cloudflare-nim",
    "pnpm audit --audit-level high",
    "security-gate.mjs",
    "CLOUDFLARE_WORKERS_DEPLOY_TOKEN",
    "CLOUDPILOT_AGENT_EXECUTION_ENABLED",
    "NVIDIA_NIM_EXECUTION_ENABLED",
    "confirm_production == 'DEPLOY'",
  ]) assert.ok(workflow.includes(required), "missing production gate: " + required);
});
