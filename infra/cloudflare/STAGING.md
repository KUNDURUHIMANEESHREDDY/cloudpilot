# CloudPilot staging: Telegram → task planner

## Safety boundary

- This config deploys a distinct Worker named `cloudpilot-edge-staging`.
- It uses a separate D1 database and separate primary/dead-letter queues.
- It contains no production D1 ID, production queue name, or AI binding.
- Do not register the production Telegram bot token's webhook against staging. Use synthetic updates or a dedicated staging bot.
- Do not run a remote migration against the production `cloudpilot` D1 database.
- Production Worker `cloudpilot-edge`, its D1 records, queues, webhook and cron remain unchanged until all gates below pass and the owner separately approves cutover.

## Preflight blockers

1. **Owner attestation received (2026-11-09):** the account is on Cloudflare Free with no subscription. The connected API identity still cannot independently read billing state, so this is recorded as owner-attested rather than API-verified. Do not enable paid products, accept upgrades or configure billing. Recheck the Dashboard before any action that could incur charges.
2. Read-only account audit confirms the staging D1 and both staging queues already exist with the expected names and IDs. The staging D1 currently has no application tables, and both queues have no Worker producer/consumer. Do not recreate these resources; initialize only the reviewed staging schema after local/CI migration validation.
3. `wrangler.staging.toml` references only the live `cloudpilot-staging` D1 ID and staging queue names. Its cost-status comment now distinguishes owner attestation from API verification. Never copy the production D1 ID into staging.
4. Configure staging-only secrets:
   - `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` for a dedicated test bot (not the production bot)
   - `CLOUDPILOT_PIPELINE_URL` for the verified existing Node control-plane HTTPS origin
   - `CLOUDPILOT_PIPELINE_API_TOKEN`
   - `CLOUDPILOT_PIPELINE_APPROVAL_TOKEN`
5. Add `CLOUDFLARE_API_TOKEN` as a **GitHub Actions environment secret** under repository Settings → Environments → `cloudpilot-staging`. This is separate from Cloudflare Worker secrets and is required by the manual staging-deploy workflow before it can install dependencies, apply migrations or deploy. Use a dedicated Cloudflare API token with only the Workers Scripts and D1 permissions Wrangler needs; do not use the Global API Key or an account-admin token. The workflow verifies the staging-only config before any remote operation. The latest manual attempt [#42621679252](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42621679252) stopped at this preflight because the environment secret was absent; migration and deploy steps were skipped.
6. The Node control plane must be reachable over HTTPS and have its PostgreSQL schema/migrations applied. Its existing owner bootstrap, task worker, provider zero-cost guard and approval store must be operational. The API route persists tasks as `waiting_approval`; it does not execute a task itself.

The current repository does not contain a verified public control-plane URL or a live PostgreSQL-backed worker endpoint. Therefore the legacy planner bridge's end-to-end staging test remains blocked until that runtime and staging-only credentials are available. Do not substitute production credentials, a paid database or an unapproved second planner. The Cloudflare-native D1 planner is a separate implementation track under ADR-0006.

## Local and CI verification

From the repository root:

```sh
node --check infra/cloudflare/src/index.mjs
node --test tests/cloudflare-worker.test.js
pnpm test
pnpm test:cloudflare-nim
```

The dedicated Cloudflare suite runs every `infra/cloudflare/tests/*.test.mjs` file. It includes a staging-configuration regression that asserts the staging Worker, D1 ID, primary queue and dead-letter queue are distinct from production, that staging has no AI binding or committed secrets, and that migrations 0001–0010 are present. This is a static configuration check; it does not apply a remote migration or deploy a Worker.

The Worker tests use a mocked D1 store, mocked Telegram sendMessage, and a mocked HTTPS control-plane endpoint. Migration 0007 widens task/run lifecycle checks while rebuilding dependent tables and copying existing IDs/events; its preservation test must pass before it is applied to any remote database. `GET /ready` must also verify the HTTPS control-plane `/health/ready` contract (service `cloudpilot-control-plane`, scope `database-schema`, status `ready`, database `connected`) and fail closed on timeout, HTTP failure or a mismatched response. This health endpoint is public; do not send the API or approval token to it. Tests must verify:
- owner allowlist and Telegram webhook secret validation;
- D1 event, task and execution-ledger persistence;
- idempotent handoff keyed by Telegram `update_id`;
- pipeline task creation and a pending owner approval;
- `/approve` uses the separate approval credential and resumes the existing task;
- `/reject` stops the existing task;
- missing/failed pipeline configuration never marks a task as dispatched;
- duplicate Telegram deliveries do not create duplicate planner tasks or repeat sent replies.

## Staging deployment (only after preflight)

```sh
npx wrangler d1 migrations apply cloudpilot-staging --remote --config infra/cloudflare/wrangler.staging.toml
npx wrangler deploy --config infra/cloudflare/wrangler.staging.toml
```

Use Wrangler's secure secret prompt for each secret; never place secret values in command arguments, source files, CI logs or chat.

Before Telegram smoke tests, verify the staging Worker `/ready` endpoint returns 200 only when the D1 bridge schema, all required bindings and the control-plane `/health/ready` response are healthy, without transmitting API/approval credentials to that public health route; verify it returns 503 when the control plane is unreachable or its schema is not ready. Register only the dedicated staging bot webhook to the staging Worker. Run a synthetic task, confirm the D1 record and run ledger, confirm the matching PostgreSQL task and pending approval, approve it, and verify the existing worker claims it. Then repeat with rejection and duplicate delivery. Export and compare production D1 counts before/after in read-only mode to prove no production record changed.

## Production cutover gate

Production remains untouched until all staging checks pass, D1/task/approval parity is verified, rollback is documented, Cloudflare Free quota headroom is confirmed, and the owner explicitly authorizes cutover. No deployment or webhook ownership change is included in this work.

## Orchestrator and memory acceptance

The current source adds migration `0008_orchestrator_memory_recovery.sql`. The staging deployment workflow applies the full migration set to the isolated `cloudpilot-staging` D1 database before publishing `cloudpilot-edge-staging`.

After deployment, verify:

1. `GET /health` returns HTTP 200.
2. `GET /ready` returns ready only after all twelve D1 tables, bridge columns, owner/Telegram bindings, and the existing control-plane readiness contract are present.
3. From the owner Telegram account, `/remember staging.note isolated` stores memory; `/memory` lists only its key; `/forget staging.note` deletes the live memory key.
4. `/task <description>` creates one task, one run, one orchestration job, append-only event records, and a bounded memory snapshot. The planner task must remain `waiting_approval`.
5. `/orchestrator` reports job states. A temporary planner failure must create a retry/dead-letter event after bounded backoff; an expired lease must be reclaimable.
6. No inference is called, no approval is synthesized, and no production D1/queue/Worker binding is referenced.

Do not apply migration `0008` to production or deploy the production Worker until the staging acceptance evidence and rollback plan are reviewed.


## D1-native staging acceptance (current release path)

The current staging configuration uses `CLOUDPILOT_PLANNER_MODE=d1-native`. This supersedes the earlier transitional Node/PostgreSQL planner-bridge prerequisites above for the staging Worker only. Production remains on its existing runtime and is not changed by this path.

The workflow now validates the dedicated staging bot credential with Telegram's read-only `getMe` method before installing dependencies, applying remote migrations, or deploying the staging Worker. An invalid/revoked token (including HTTP 401) stops before any staging D1 or Worker mutation; the token itself is never written to logs. The later `setWebhook` and `getWebhookInfo` steps still verify webhook registration after deployment.

The current manual `CloudPilot Staging Deploy` workflow:

1. Runs build, workforce, Cloudflare regression, dependency-audit and secret-scan gates.
2. Applies all reviewed migrations through `0009_d1_native_approvals.sql` to `cloudpilot-staging` only.
3. Deploys `cloudpilot-edge-staging` only and installs the dedicated staging Telegram bot secrets.
4. Checks `/health` and `/ready`, registers the dedicated staging bot webhook, then runs `infra/cloudflare/scripts/staging-acceptance.mjs`.

The live acceptance runner sends signed synthetic Telegram webhook updates to the staging Worker and verifies the resulting D1 records plus actual Telegram reply delivery. It covers duplicate-update recovery/idempotency, task creation, owner approval, rejection, and the invariant that approval leaves the task blocked at `awaiting_provider` while inference is disabled. The local Cloudflare suite additionally exercises transient delivery retry and expired-approval recovery against an in-memory SQLite database built from the real migrations.

Before dispatching the workflow:

### Obtain the dedicated staging bot ID on Windows

The workflow reads `TELEGRAM_STAGING_BOT_ID` from the GitHub environment's **Variables** (not Secrets). Obtain the numeric ID from Telegram's read-only `getMe` response without putting the bot token in shell history or command-line arguments:

```powershell
$secureToken = Read-Host "Dedicated staging bot token" -AsSecureString
$token = [System.Net.NetworkCredential]::new("", $secureToken).Password
try {
  $response = Invoke-RestMethod -Method Get -TimeoutSec 15 -Uri ("https://api.telegram.org/bot{0}/getMe" -f $token)
  if (-not $response.ok -or $null -eq $response.result.id) {
    throw "Telegram did not return a bot identity."
  }
  "TELEGRAM_STAGING_BOT_ID={0}" -f $response.result.id
}
catch {
  throw "Could not verify the staging bot identity. Check the dedicated staging token privately and retry."
}
finally {
  $token = $null
  $secureToken = $null
}
```

Copy only the numeric ID into repository Settings → Environments → `cloudpilot-staging` → Variables as `TELEGRAM_STAGING_BOT_ID`. In repository Settings → Environments → `cloudpilot-staging` → Secrets, keep `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `CLOUDFLARE_API_TOKEN`. Do not use the production bot or production token.

Then:
- Set the GitHub Actions environment variable `TELEGRAM_STAGING_BOT_ID` to the numeric ID returned by `getMe` for the dedicated staging bot. The workflow compares the token's live bot identity with this value before migrations or deployment; do not set it to the production bot ID.

- In Telegram, open the **dedicated staging bot** and send `/start` once so it can reply to the owner chat.
- In GitHub repository Settings → Environments → `cloudpilot-staging`, configure `CLOUDFLARE_API_TOKEN`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_WEBHOOK_SECRET`. Use a bot created specifically for staging; never reuse the production bot token.
- Confirm the `cloudpilot` self-hosted Windows runner is online. The workflow is manual and runs on that labelled runner.
- Keep the production Worker, production D1, production queues and production webhook untouched.

After the workflow succeeds, open the staging bot in Telegram. Use `/help`, then `/task <description>`, `/approvals`, `/approve <approval-id> <reason>`, `/reject <approval-id> <reason>`, `/tasks`, and `/orchestrator`. Task approval authorizes the approved plan to enter the staging dispatcher when both runtime gates and the current NVIDIA entitlement marker are valid. High-risk and side-effect steps still require a separate, exact-action owner approval.

The workflow's live synthetic acceptance messages are delivered to the owner in the staging Telegram chat. A successful run is staging evidence, not production authorization. Production still requires the separate release gates in `docs/PRODUCTION-RELEASE-GATES.md`.


## Central orchestrator agent runtime (migration 0010)

The D1-native path now includes a durable per-step ledger and a scheduled agent-dispatch controller. The controller only considers tasks with an approved `task_approvals` record and an approved execution plan. It claims jobs with a lease, persists step state, checks dependencies, records progress in task-run/orchestrator events, evaluates worker evidence, and marks completion only after all steps are accepted.

The Cloudflare Worker runtime supports bounded cognitive steps plus allowlisted adapters for public research, data analysis, repository reads/writes, staging verification/deployment, and Telegram notifications. Adapter credentials and configuration must be present. Side-effect tools require a separate single-use owner approval bound to the SHA-256 hash of the exact action; unsupported or unconfigured adapters fail closed.

Execution requires all of the following explicit Worker flags and the current verified zero-cost NVIDIA entitlement: `CLOUDPILOT_AGENT_EXECUTION_ENABLED=true`, `NVIDIA_NIM_EXECUTION_ENABLED=true`, and the adapter's entitlement verification. These flags are enabled on the isolated staging Worker after owner attestation of NVIDIA free-tier eligibility. Staging inference remains bounded by the adapter quota (10 requests/day, 10,000 conservative quota units/day, 8 KB input, 1,000 output tokens) and zero-cost reservation checks. Production flags remain off. Model planning has its own explicit flags.  Provider failures are bounded; ambiguous inference reservations remain consumed and no provider fallback is used. Any step that cannot be verified is held for owner review.

The 15-minute Cron invokes the dispatcher, but a tick does not imply that a task ran: approval, plan status, execution flags, provider eligibility, dependencies and tool-adapter availability are checked on every dispatch.
