# CloudPilot staging operations

## Safety boundary

- Staging Worker: `cloudpilot-edge-staging`.
- Staging D1: `cloudpilot-staging`, ID `2d9e4f2f-2f3c-4f50-93d1-eed89890f80e`.
- Staging queue: `cloudpilot-events-staging`; dead-letter queue: `cloudpilot-events-dlq-staging`.
- Staging Telegram bot only. Never register the production bot token against the staging webhook.
- The staging workflow has no `push` trigger. It runs only when an owner manually dispatches `CloudPilot Staging Deploy` or when CloudPilot dispatches an exact owner-approved staging action.
- The workflow is pinned to the local Windows runner labels `[self-hosted, Windows, X64]`.
- Production Worker `cloudpilot-edge`, production D1, production queues, production Telegram webhook and production deployment settings are not used by this workflow.

Cloudflare Free status remains owner-attested (2026-11-09); the connected API identity cannot independently read billing state. Do not enable paid products, upgrades or billing.

## Inference lock

The staging TOML intentionally sets all of these to `false`:

- `CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED`
- `NVIDIA_NIM_PLANNING_ENABLED`
- `CLOUDPILOT_AGENT_EXECUTION_ENABLED`
- `NVIDIA_NIM_EXECUTION_ENABLED`

There is no committed `NVIDIA_NIM_FREE_TIER_VERIFIED_AT` marker. An API key by itself is not proof of zero-cost eligibility. Do not add the verification timestamp or enable planning/execution until the NVIDIA account's free-tier entitlement, exact model ID, quota/rate limits and billing behavior have been independently confirmed.

With inference disabled, the live staging acceptance suite verifies D1 task creation, owner approval, rejection, duplicate delivery, recovery state and the execution lock. It deliberately does not dispatch agents. Live multi-agent execution remains gated on verified zero-cost inference.

## Required GitHub environment configuration

Create/use the GitHub Actions environment named `cloudpilot-staging`.

**Secrets**

| Secret | Required scope / purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Dedicated Cloudflare token with only the staging Worker and staging D1 permissions needed for deploy, migration and D1 query |
| `CLOUDPILOT_GITHUB_TOKEN` | Fine-grained token restricted to `KUNDURUHIMANEESHREDDY/cloudpilot`; Contents read/write and Actions write only |
| `TELEGRAM_BOT_TOKEN` | Dedicated staging bot token, not the production bot |
| `TELEGRAM_WEBHOOK_SECRET` | Dedicated staging webhook secret |

**Environment variable**

- `TELEGRAM_STAGING_BOT_ID`: numeric Telegram bot ID returned by `getMe`.

Do not use a Global GitHub token, organization-wide token, Cloudflare Global API Key or production Telegram credentials. The staging workflow installs the three Worker secrets from the GitHub environment; secret values are never committed to TOML or source files.

## Configure the staging Telegram bot securely

In GitHub, open **Settings → Environments → cloudpilot-staging**.

- **Settings → Environments → cloudpilot-staging → Variables**: add the staging bot ID.
- **Settings → Environments → cloudpilot-staging → Secrets**: add the bot token and webhook secret.

- Under **Variables**, add `TELEGRAM_STAGING_BOT_ID` with the numeric ID returned by Telegram `getMe`. Do not set it to the production bot ID.
- Under **Secrets**, add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`. Keep the token in the GitHub secret store; never paste it into a workflow command, source file, TOML file or shell command argument.
- Also add `CLOUDFLARE_API_TOKEN` and `CLOUDPILOT_GITHUB_TOKEN` as described above.

If you must manually inspect a dedicated staging bot token in a local PowerShell session, use a hidden prompt and pass it through standard input, never a command-line argument:

```powershell
$secureToken = Read-Host "Dedicated staging bot token" -AsSecureString
$token = [System.Net.NetworkCredential]::new("", $secureToken).Password
try {
  $token | pnpm dlx wrangler@4 secret put TELEGRAM_BOT_TOKEN --config infra/cloudflare/wrangler.staging.toml
} finally {
  $token = $null
  $secureToken.Dispose()
}
```

The normal staging workflow provisions Worker secrets from GitHub environment secrets, so this manual command is not needed during routine deployments.

## Local CI runner

Keep the local Windows runner process active in its PowerShell window:

```powershell
cd C:\Users\himan\actions-runner-clean
.\run.cmd
```

The CI and staging workflows use the runner's default labels: `self-hosted`, `Windows`, `X64`. The runner must remain online while jobs are queued or running. The CI workflow executes build/regression tests, Cloudflare migration and inference fail-closed tests, dependency audit, tracked-file secret scan and operational script validation.

## Bootstrap staging

After all four GitHub environment secrets and `TELEGRAM_STAGING_BOT_ID` are configured:

1. Open the repository's **Actions** tab.
2. Select **CloudPilot Staging Deploy**.
3. Select **Run workflow**, branch `main`, mode `bootstrap`.
4. Approve the `cloudpilot-staging` environment gate if GitHub requests it.
5. Keep the local runner online and wait for the workflow.

The bootstrap sequence validates credentials and staging-only configuration, installs locked dependencies, runs tests/security gates, applies migrations 0001–0011 to staging D1 only, deploys the staging Worker, installs Worker secrets, verifies `/health` and `/ready`, registers the staging Telegram webhook and runs `infra/cloudflare/scripts/staging-acceptance.mjs`.

If a required secret is missing or invalid, preflight stops before remote migrations or Worker deployment. Do not work around a failed preflight by using production credentials.

## Approved staging deployment actions

CloudPilot's `cloudflare_staging` deploy adapter is a side effect and always requires a separate owner step approval. The approval is bound to the exact action JSON and SHA-256 hash, is single-use, and is consumed before workflow dispatch.

The workflow's `approved_action` mode independently checks that:

- the approval is consumed and belongs to the configured owner;
- the action hash matches the exact stored action JSON;
- the action is a high-risk staging deployment;
- the approval is in the dedicated staging D1 database.

Production D1 IDs are rejected. If a dispatch or deployment outcome is ambiguous, the approval cannot be replayed automatically; the step is held for owner review.

## Live staging acceptance

The bootstrap workflow's acceptance script verifies:

- staging `/health` and D1-native `/ready`;
- signed synthetic Telegram webhook updates;
- task, approval, execution-plan, run and job persistence;
- duplicate Telegram update idempotency;
- task-level approve and reject transitions;
- per-step action inspection, hash mismatch rejection, approval/resume and rejection;
- expiry and recovery state;
- inference remains disabled and no agent step is dispatched.

These are staging D1/Telegram acceptance tests. They do not claim that multi-agent inference or external side effects are live while NVIDIA remains unverified.

## Useful local commands

From the repository root:

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm test:cloudflare-nim
pnpm audit --audit-level high
node scripts/security-gate.mjs
```

Do not apply staging migrations to the production database. Do not deploy production until staging acceptance, provider verification, multi-agent execution tests and all production security gates pass.
