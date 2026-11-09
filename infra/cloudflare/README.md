# CloudPilot Cloudflare edge runtime

**Status: Cloudflare Worker task-inbox slice deployed on 2026-11-09.** D1 task tables are applied and the new Worker version has 100% traffic. Telegram `/task` and `/tasks` commands were externally smoke-tested successfully on 2026-11-09. This is not a completed migration or an AI-agent runtime.

## What this slice provides

- `GET /health`: non-sensitive liveness response.
- `GET /ready`: readiness check for required bindings and all seven D1 runtime tables; returns only ready/not-ready without exposing configuration details.\n- Owner-only `/task <description>` and `/tasks` Telegram commands: persist task requests and list the latest ten. New tasks are marked `awaiting_provider`; this is durable intake only, not agent execution.
- `POST /telegram/webhook`: validates Telegram's webhook secret header and refuses ingestion when any owner-reply binding is missing, then queues a validated update.
- Queue consumer: idempotently stores Telegram updates in D1 and sends owner-verified replies through a D1 outbox. It also persists owner `/task` requests and returns their held status.
- Cron trigger: writes a scheduler heartbeat only; it does not claim to run autonomous agents.

No bot token, GitHub credentials, source records, or secret values belong in this directory or Git history.

## Provisioned Cloudflare resources

The Cloudflare API confirmed these resources on 2026-11-09: Worker `cloudpilot-edge` (100% traffic on the current deployment; workers.dev enabled), D1 database `cloudpilot`, queue `cloudpilot-events`, dead-letter queue `cloudpilot-events-dlq`, and a `*/15 * * * *` Cron Trigger. The primary queue has one Worker producer and one consumer. The Worker has D1/queue bindings, an owner-identity binding, Telegram token/webhook secret bindings, and a Workers AI binding named `AI`. Secret values were not read.

The account's billing/plan state has not been verified. Resource existence does not prove the ₹0/no-card requirement; do not claim that constraint is certified.

Current configuration and bindings:

- `wrangler.toml` contains the provisioned D1 database ID and the `cloudpilot-events` producer/consumer configuration.
- The Worker has `TELEGRAM_WEBHOOK_SECRET` and `TELEGRAM_BOT_TOKEN` secret bindings plus the owner-identity binding. Only secret names were inspected; values were not read.
- Migrations `0001`–`0004` define event, reply-outbox, heartbeat, task, task-event, task-run, and task-run-event tables. All seven required tables were confirmed in live D1.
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

- The new Worker version is deployed at 100% traffic. Its current version ID is `c2d84019-be5a-4d7c-8353-eb7783438e4b`. The existing D1, queue producer/consumer, dead-letter queue, Telegram secret bindings, and `*/15 * * * *` Cron schedule were confirmed after deployment. Telegram `/task` and `/tasks` have been externally smoke-tested. `/ready` has not been externally smoke-tested. Tasks and their run-ledger records remain `awaiting_provider`; this is durable orchestration bookkeeping, not AI execution.
- The cron handler writes a scheduler heartbeat only; it is not the 48-hour project cycle. At 2026-11-09 11:17 IST, D1 contained the expected event/outbox/heartbeat tables, 5 inbound Telegram events, 1 sent reply, and a recent scheduler heartbeat. This is aggregate evidence, not a complete external HTTP acceptance test.
- This Worker does not replace PostgreSQL, Docker, the long-running Node worker, or the code-execution sandbox.
- D1 is not PostgreSQL. A full migration requires a separately reviewed schema/data adapter and verified export of all seven AppDeploy tables.
- AppDeploy remains authoritative and online. Do not switch Telegram webhook ownership or cut over until data parity, auth, retries, restore, and rollback checks pass.
- The task inbox, durable task-run ledger, and Workers AI binding are deployed. Telegram `/task`, `/tasks`, and `/task-status` were externally smoke-tested successfully. The new `/provider` command is ready for a Telegram smoke test. The updated Node test suite has not been executed in this environment. Task runs remain `awaiting_provider`; AI inference is intentionally disabled and no execution consumer is enabled. Before enabling inference, confirm the account is on Workers Free and implement daily usage caps, approval checks, bounded orchestration, and dead-letter replay.


## Inference provider selection (2026-11-09)

- Selected primary provider: Cloudflare Workers AI; model: `@cf/zai-org/glm-4.7-flash`.
- `infra/cloudflare/wrangler.toml` declares the `AI` binding. The Worker exposes `/provider` to report binding availability and the fail-closed state.
- AI execution is deliberately disabled. The Cloudflare connection cannot read the account subscription/plan endpoint (Billing Read permission is unavailable), so Workers Free eligibility cannot be verified from this connection. No inference request has been sent. Do not enable inference or claim ₹0 usage until the account is confirmed on Workers Free in the dashboard.
- On Workers Free, Cloudflare documents 10,000 Neurons/day and says requests fail when the free allocation is exceeded. On Workers Paid, usage beyond that allocation is billable. Never use AI Gateway unified billing, third-party models, a paid plan, or paid fallback for CloudPilot.
- GLM-4.7-Flash is listed as Free-plan eligible and supports function calling, but the free allocation is capped and can be exhausted by other account workloads.


## Telegram task-planner bridge — prepared, not deployed

The repository now contains a source-level bridge from owner Telegram `/task` messages to the existing authenticated Node control plane:

- The Worker stores the Telegram task, D1 event and D1 execution-ledger rows first, then hands the request to `POST /v1/telegram/tasks` using the Telegram update ID as an idempotency key.
- The Node API persists the corresponding existing PostgreSQL task in `waiting_approval` and creates the owner approval in the same database transaction. The normal task worker cannot claim it while it is waiting.
- Telegram `/approve <approval-id> <reason>` and `/reject <approval-id> <reason>` call the existing approval decision API with the separate approval credential. Approval resumes the existing task; rejection stops it.
- The D1 migration `0005_pipeline_bridge.sql` is additive and adds only pipeline linkage metadata. It does not drop, rewrite, export, or delete existing D1 events/tasks/runs.
- `wrangler.staging.toml` names a separate staging Worker, D1 database and queues. It deliberately has no AI binding and contains no production D1 ID or production queue names.

**This is committed source code, not a verified live integration.** The existing Node control plane has no verified reachable HTTPS URL or live PostgreSQL-backed worker endpoint in the connected environment. The Cloudflare account's Free plan/no-card status is also not verified. Do not set the new Worker secrets, apply a remote migration, deploy staging, register a webhook, or deploy production until those prerequisites and the staging runbook gates pass. The currently deployed production Worker version is unchanged by these source commits.

See [STAGING.md](STAGING.md) for the isolated staging procedure and acceptance gates.
