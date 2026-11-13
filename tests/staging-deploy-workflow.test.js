import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(resolve(ROOT, '.github', 'workflows', 'deploy-staging.yml'), 'utf8');

test('staging Telegram bot credentials are validated before remote D1 or Worker changes', () => {
  const preflightStart = workflow.indexOf('      - name: Validate staging Telegram bot credential before deployment');
  const preflightEnd = workflow.indexOf('      - name: Install locked dependencies', preflightStart + 1);
  const migration = workflow.indexOf('      - name: Apply migrations to staging D1 only');
  const deployment = workflow.indexOf('      - name: Deploy staging Worker only');

  assert.ok(preflightStart >= 0, 'credential preflight step must exist');
  assert.ok(preflightEnd > preflightStart, 'credential preflight must precede dependency installation');
  assert.ok(preflightStart < migration, 'Telegram credential validation must precede staging migrations');
  assert.ok(preflightStart < deployment, 'Telegram credential validation must precede Worker deployment');
  assert.ok(workflow.includes('TELEGRAM_STAGING_BOT_ID: ${{ vars.TELEGRAM_STAGING_BOT_ID }}'), 'the expected bot ID must come from the staging environment');
  assert.ok(workflow.includes('[long]::TryParse($env:TELEGRAM_STAGING_BOT_ID'), 'the configured bot ID must be validated as a positive integer');

  const preflight = workflow.slice(preflightStart, preflightEnd);
  assert.match(preflight, /\/getMe/, 'preflight must verify the token with Telegram');
  assert.match(preflight, /result\.is_bot/, 'preflight must reject a non-bot identity');
  assert.match(preflight, /HTTP \$status/, 'preflight must report a safe HTTP diagnostic');
  assert.match(preflight, /No staging migrations or Worker deployment were attempted/);
  assert.doesNotMatch(preflight, /Write-Host[^\r\n]*botToken/i, 'the bot token must never be logged');
  assert.match(preflight, /TELEGRAM_STAGING_BOT_ID/, 'preflight must compare against the explicitly configured staging bot');
  assert.match(preflight, /result\.id/, 'preflight must verify the expected bot ID');
  assert.match(preflight, /configured dedicated staging bot/);
});


test('staging bot ID runbook uses a hidden prompt and keeps the token out of command arguments', () => {
  const runbook = readFileSync(resolve(ROOT, 'infra', 'cloudflare', 'STAGING.md'), 'utf8');

  assert.match(runbook, /Read-Host "Dedicated staging bot token" -AsSecureString/);
  assert.match(runbook, /NetworkCredential/);
  assert.match(runbook, /TELEGRAM_STAGING_BOT_ID/);
  assert.match(runbook, /→ Variables/);
  assert.match(runbook, /TELEGRAM_WEBHOOK_SECRET/);
  assert.match(runbook, /→ Secrets/);
  assert.match(runbook, /do not set it to the production bot ID/i);
});

test('staging acceptance performs a Worker redeploy and verifies durable state afterward', () => {
  const acceptance = readFileSync(resolve(ROOT, 'infra', 'cloudflare', 'scripts', 'staging-acceptance.mjs'), 'utf8');
  const restart = readFileSync(resolve(ROOT, 'infra', 'cloudflare', 'scripts', 'staging-restart-verification.mjs'), 'utf8');
  const acceptanceStep = workflow.indexOf('      - name: Run live staging Telegram task acceptance tests');
  const restartStep = workflow.indexOf('      - name: Restart staging Worker after persisting acceptance state');
  const verifyStep = workflow.indexOf('      - name: Verify task state survived Worker restart');

  assert.ok(acceptanceStep >= 0 && restartStep > acceptanceStep && verifyStep > restartStep);
  assert.match(acceptance, /GITHUB_OUTPUT/);
  assert.match(acceptance, /task_id=/);
  assert.match(acceptance, /memory_key=/);
  assert.match(restart, /SELECT COUNT\(\*\) AS total FROM tasks WHERE id=\?/);
  assert.match(restart, /SELECT COUNT\(\*\) AS total FROM agent_memory WHERE owner_id=\? AND memory_key=\?/);
  assert.match(restart, /STAGING_RESTART_PERSISTENCE_OK/);
});

test('staging acceptance performs encrypted D1 backup and isolated restore without production resources', () => {
  const backupStep = workflow.indexOf('      - name: Verify encrypted staging D1 backup can be restored');
  const successRecord = workflow.indexOf('      - name: Record successful approved staging action in D1');
  const backup = workflow.slice(backupStep, successRecord);

  assert.ok(backupStep >= 0 && successRecord > backupStep);
  assert.match(backup, /d1 export cloudpilot-staging --remote/);
  assert.match(backup, /d1-backup-crypto\.mjs encrypt staging\.sql staging\.sql\.enc/);
  assert.match(backup, /d1-backup-crypto\.mjs decrypt staging\.sql\.enc staging-verification\.sql/);
  assert.match(backup, /d1-restore-drill\.mjs staging-verification\.sql/);
  assert.match(backup, /finally/);
  assert.match(backup, /staging-verification\.sql/);
  assert.doesNotMatch(backup, /cloudpilot --remote|35047d34-b8f4-4a2a-9321-fb5b5e48e409|wrangler\.toml/);
});
