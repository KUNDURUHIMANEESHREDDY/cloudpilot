# CloudPilot Cloudflare edge runtime

**Status: scaffold committed; not deployed.** This is a safe first slice, not a completed migration.

## What this slice provides

- `GET /health`: non-sensitive runtime health response.
- `POST /telegram/webhook`: validates Telegram's webhook secret header and queues a validated update.
- Queue consumer: idempotently stores Telegram update IDs in D1.
- Cron trigger: writes a scheduler heartbeat only; it does not claim to run autonomous agents.

No bot token, GitHub credentials, source records, or secret values belong in this directory or Git history.

## Required Cloudflare resources

Create these resources in the Cloudflare dashboard on the Free plan, after confirming the account can use them without adding a payment method:

1. Worker named `cloudpilot-edge`.
2. D1 database named `cloudpilot`; replace the placeholder `database_id` in `wrangler.toml`.
3. Queue named `cloudpilot-events`.
4. Dead-letter queue named `cloudpilot-events-dlq`.
5. Worker secrets: `TELEGRAM_WEBHOOK_SECRET` and (only when the Telegram bot API is called by a later implementation) `TELEGRAM_BOT_TOKEN`.

The Worker config is intentionally not deployable until the real D1 ID and queues exist. Do not add a billing method or accept a paid upgrade.

## Local verification and deployment

From the repository root:

```sh
npx wrangler --version
npx wrangler d1 migrations apply cloudpilot --local
npx wrangler dev --config infra/cloudflare/wrangler.toml
```

After resources are provisioned and secrets entered through Cloudflare's secret manager:

```sh
npx wrangler d1 migrations apply cloudpilot --remote --config infra/cloudflare/wrangler.toml
npx wrangler deploy --config infra/cloudflare/wrangler.toml
```

Never put secret values in command-line arguments, shell history, CI logs, or committed files. Use Wrangler's interactive secret prompt or the Cloudflare dashboard.

## Important limitations

- The current queue consumer stores inbound Telegram updates; it does not execute AI tasks or send Telegram replies.
- The cron handler is a heartbeat, not the 48-hour project cycle.
- This Worker does not replace PostgreSQL, Docker, the long-running Node worker, or the code-execution sandbox.
- D1 is not PostgreSQL. A full migration requires a separately reviewed schema/data adapter and verified export of all seven AppDeploy tables.
- AppDeploy remains authoritative and online. Do not switch Telegram webhook ownership or cut over until data parity, auth, retries, restore, and rollback checks pass.
- Add bounded orchestration, deduplication, approval checks, usage caps, and dead-letter replay before enabling autonomous execution.
