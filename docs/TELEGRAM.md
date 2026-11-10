# Telegram control channel

CloudPilot's Telegram process uses the official Bot API through long polling. It does not expose a public webhook.

## Setup

1. Create a bot through Telegram's BotFather and store its token as `TELEGRAM_BOT_TOKEN`.
2. Obtain your numeric Telegram user ID and set it in `TELEGRAM_ALLOWED_USER_IDS`. Only private chats from those user IDs are accepted; group chats are ignored.
3. Set `CONTROL_PLANE_URL` to the local control-plane URL or an HTTPS URL. Plain HTTP is accepted only for loopback addresses.
4. Configure `CONTROL_PLANE_API_TOKEN` and the separate `CONTROL_PLANE_APPROVAL_TOKEN`.
5. Apply database migrations, then run `npm run start:api` and `npm run start:telegram`.

## Commands

- `/status` — control-plane/database readiness.
- `/tasks` — recent task statuses and departments.
- `/approvals` — pending approvals.
- `/approve <approval-id> <reason>` — approve using the separate step-up credential.
- `/reject <approval-id> <reason>` — reject a pending approval.
- `/help` — command reference.

Pending approvals are proactively sent to every allowlisted user. The bot does not expose raw approval inputs or code in notifications.

## Security and operations

- Telegram updates are accepted only from allowlisted private-chat user IDs.
- A PostgreSQL advisory lock prevents multiple pollers from consuming the same bot token.
- Update offsets are persisted so restarts resume polling.
- Approval decisions require the separate approval token; the ordinary control-plane API token is not sufficient.
- Do not expose the bot token in logs or commit it to Git.
- The control-plane URL must use HTTPS when it is not loopback.

WhatsApp Business Cloud API and rich proactive task-result notifications remain separate implementation work.


## Telegram Business updates

The Cloudflare edge webhook accepts both ordinary `message` updates and Telegram Business `business_message` updates. For Business messages, the worker persists the `business_connection_id` in the durable reply outbox and includes that same ID when calling `sendMessage`; retries therefore retain the original authorized reply route. The D1 migration `0012_telegram_business_message_outbox.sql` adds this nullable field without changing existing outbox rows.

Only the configured owner ID is accepted. Business connection metadata does not expand the owner allowlist. Live production ingress must still be verified against a fresh Telegram update and matching D1 event/outbox records; unit tests alone do not certify the webhook.
