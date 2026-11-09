# CloudPilot Cloudflare edge runtime

**Status: Cloudflare resources provisioned and Worker deployed; the narrow Telegram/scheduler slice is partially runtime-verified as of 2026-11-09 11:17 IST.** This is not a completed migration or an AI-agent runtime.

## What this slice provides

- `GET /health`: non-sensitive liveness response.
- `GET /ready`: source-level readiness check for required bindings and all five D1 runtime tables; returns only ready/not-ready without exposing configuration details. This route is committed to GitHub source but is not in the currently deployed Worker until a separately authorized deployment.\n- Owner-only `/task <description>` and `/tasks` Telegram commands: persist task requests and list the latest ten. New tasks are marked `awaiting_provider`; this is durable intake only, not agent execution.
- `POST /telegram/webhook`: validates Telegram's webhook secret header and refuses ingestion when any owner-reply binding is missing, then queues a validated update.
- Queue consumer: idempotently stores Telegram updates in D1 and sends owner-verified `/start`, `/help`, `/status`, and generic receipt replies through a D1 outbox. It does not execute AI tasks.
- Cron trigger: writes a scheduler heartbeat only; it does not claim to run autonomous agents.

No bot token, GitHub credentials, source records, or secret values belong in this directory or Git history.

## Provisioned Cloudflare resources

The Cloudflare API confirmed these resources on 2026-11-09: Worker `cloudpilot-edge` (100% traffic on the current deployment; workers.dev enabled), D1 database `cloudpilot`, queue `cloudpilot-events`, dead-letter queue `cloudpilot-events-dlq`, and a `*/15 * * * *` Cron Trigger. The primary queue has one Worker producer and one consumer. The Worker has D1/queue bindings, an owner-identity binding, and Telegram token/webhook secret bindings. Secret values were not read.

The account's billing/plan state has not been verified. Resource existence does not prove the ₹0/no-card requirement; do not claim that constraint is certified.

Current configuration and bindings:

- `wrangler.toml` contains the provisioned D1 database ID and the `cloudpilot-events` producer/consumer configuration.
- The Worker has `TELEGRAM_WEBHOOK_SECRET` and `TELEGRAM_BOT_TOKEN` secret bindings plus the owner-identity binding. Only secret names were inspected; values were not read.
- The first two D1 migrations define the runtime event, reply-outbox, and heartbeat tables. The live database has those tables. A third migration (`0003_task_inbox.sql`) now defines durable task and task-event tables in GitHub source; it has **not** been applied to the live D1 database.
- Do not add a billing method or accept a paid upgrade. Verify the account's free-plan eligibility and quotas before any further deployment or workload expansion.

## Local verification and deployment

From the repository root:

```sh
npx wrangler --version
npx wrangler d1 migrations apply cloudpilot --local
npx wrangler dev --config infra/cloudflare/wrangler.toml
```

For an intentionally authorized future deployment after code review and runtime verification:

```sh
npx wrangler d1 migrations apply cloudpilot --remote --config infra/cloudflare/wrangler.toml
npx wrangler deploy --config infra/cloudflare/wrangler.toml
```

Never put secret values in command-line arguments, shell history, CI logs, or committed files. Use Wrangler's interactive secret prompt or the Cloudflare dashboard.

## Important limitations

- The currently deployed queue consumer persists inbound Telegram updates and sends a limited owner-only reply set (`/start`, `/help`, `/status`, and generic receipt acknowledgments). It does not execute AI tasks, create projects, manage approvals, or run the 48-hour project cycle. The new `/ready` source route has not been deployed.
- The cron handler writes a scheduler heartbeat only; it is not the 48-hour project cycle. At 2026-11-09 11:17 IST, D1 contained the expected event/outbox/heartbeat tables, 5 inbound Telegram events, 1 sent reply, and a recent scheduler heartbeat. This is aggregate evidence, not a complete external HTTP acceptance test.
- This Worker does not replace PostgreSQL, Docker, the long-running Node worker, or the code-execution sandbox.
- D1 is not PostgreSQL. A full migration requires a separately reviewed schema/data adapter and verified export of all seven AppDeploy tables.
- AppDeploy remains authoritative and online. Do not switch Telegram webhook ownership or cut over until data parity, auth, retries, restore, and rollback checks pass.
- Before the task-inbox change can run, review and apply migration `0003_task_inbox.sql`, deploy the Worker in a separately authorized step, and run the updated tests. Then add bounded orchestration, deduplication, approval checks, usage caps, and dead-letter replay before enabling autonomous execution.
