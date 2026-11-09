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
5. The Node control plane must be reachable over HTTPS and have its PostgreSQL schema/migrations applied. Its existing owner bootstrap, task worker, provider zero-cost guard and approval store must be operational. The API route persists tasks as `waiting_approval`; it does not execute a task itself.

The current repository does not contain a verified public control-plane URL or a live PostgreSQL-backed worker endpoint. Therefore the legacy planner bridge's end-to-end staging test remains blocked until that runtime and staging-only credentials are available. Do not substitute production credentials, a paid database or an unapproved second planner. The Cloudflare-native D1 planner is a separate implementation track under ADR-0006.

## Local and CI verification

From the repository root:

```sh
node --check infra/cloudflare/src/index.mjs
node --test tests/cloudflare-worker.test.js
pnpm test
pnpm test:cloudflare-nim
```

The dedicated Cloudflare suite runs every `infra/cloudflare/tests/*.test.mjs` file. It includes a staging-configuration regression that asserts the staging Worker, D1 ID, primary queue and dead-letter queue are distinct from production, that staging has no AI binding or committed secrets, and that migrations 0001–0007 are present. This is a static configuration check; it does not apply a remote migration or deploy a Worker.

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
