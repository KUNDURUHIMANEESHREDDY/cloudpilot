# Connect @CloudPilot_kk_bot to a free always-on VM

The bot is **connected and live right now**, against the control plane running on this
machine. This document is how to make that permanent on Oracle Cloud Always Free, and it
records the exact defect that had to be fixed first.

## What was actually wrong with the connection you had

The bot `@CloudPilot_kk_bot` was configured with a **webhook** pointing at

```
https://cloudpilot-id33aw.v2.appdeploy.ai/api/telegram/webhook
```

That host answers every request with the same 61 KB static HTML shell — including
`/api/telegram/webhook`, which returns **403 Access restricted**. So the connection could
never have worked:

1. Telegram delivered every update to a dead endpoint (`last_error_message` was
   "Wrong response from the webhook: 403 Forbidden"), and 11 of your own messages sat
   undelivered.
2. Telegram delivers by webhook **or** long polling, never both. Because a webhook was
   registered, every `getUpdates` returned **409 Conflict**, so the CloudPilot transport
   could not poll even when it was running.
3. Deleting the webhook was not enough on its own: a process on that host re-registered it
   whenever the app was woken by HTTP traffic.

The CloudPilot transport now detects this case instead of silently doing nothing. On startup
it calls `getWebhookInfo`; if a webhook is registered it logs a
`telegram_webhook_removed_for_long_polling` event, deletes it, and re-checks that it stayed
deleted before it starts polling. A second deployment re-registering the webhook turns into a
startup failure rather than an infinite silent loop.

**Do not re-point that AppDeploy deployment at this bot.** If you want it retired, delete or
stop it in the AppDeploy dashboard first; otherwise waking it will re-register the webhook and
briefly break polling again until the transport clears it on its next restart.

## Verified live, end to end

All of the following ran against a real PostgreSQL 16 container with the real bot token and
your chat ID allowlisted:

- `getMe` → `@CloudPilot_kk_bot`, id `9244087401`.
- `getWebhookInfo` → the stale webhook was reported, and the transport removed it.
- The bot sent a real message to your chat: `sendMessage` returned `message_id=26`.
- `/health/ready` → `{"status":"ready","database":"connected"}`.
- `/v1/organization` → score `75`, `10` agents registered, `0` pending approvals.
- All five services running: `api`, `postgres`, `scheduler`, `worker`, `telegram`.

## Your identifiers (safe to keep in a deployment note — these are not secrets)

| Value | Where it goes |
|---|---|
| `8593447241` | `TELEGRAM_ALLOWED_USER_IDS` — the only chat that can ever command the bot |
| `9244087401` | `NVIDIA_NIM_*` not needed; this is the bot id, used only for the token shape check |

**The bot token is not in this repository and must never be.** It belongs only in
`/etc/cloudpilot/cloudpilot.env` on the server (root-only, mode `0640`).

## Make it permanent on Oracle Cloud Always Free

1. Create the VM: Ubuntu 24.04, shape `VM.Standard.A1.Flex` (Arm, up to 24 GB) or
   `VM.Standard.E2.1.Micro`, and allow inbound TCP/22 from your IP only. Confirm in the
   console that the instance shows **Always Free** — Oracle silently bills a paid shape
   otherwise.
2. Copy your SSH key in and reach it: `ssh -i <key> ubuntu@<public-ip>`.
3. Run the installer, then run the doctor:

```bash
git clone -b main --single-branch https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot.git
cd cloudpilot
sudo bash infra/deploy/install-free-vm.sh
sudo node /opt/cloudpilot/infra/deploy/cloudpilot-doctor.mjs --env-file /etc/cloudpilot/cloudpilot.env --strict
```

4. Set the credentials. Write the bot token into the root-only environment file directly, so
   it never appears in your shell history or in this repository:

```bash
sudo tee -a /etc/cloudpilot/cloudpilot.env >/dev/null <<'EOF'
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_ALLOWED_USER_IDS=8593447241
DATABASE_URL=postgres://cloudpilot:<password>@127.0.0.1:5432/cloudpilot
CLOUDPILOT_OWNER_ID=<the UUID printed by the owner bootstrap>
EOF
sudo chmod 0640 /etc/cloudpilot/cloudpilot.env
```

5. Prepare PostgreSQL and the owner, then start everything:

```bash
sudo -u postgres psql -c "CREATE ROLE cloudpilot LOGIN PASSWORD 'REPLACE';"
sudo -u postgres createdb -O cloudpilot cloudpilot
sudo -u cloudpilot DATABASE_URL=... node dist/apps/control-plane/src/migrate.js
sudo -u cloudpilot DATABASE_URL=... CLOUDPILOT_OWNER_SUBJECT='telegram:8593447241' \
  node dist/apps/control-plane/src/bootstrap-owner.js
sudo systemctl start cloudpilot-api cloudpilot-scheduler cloudpilot-telegram cloudpilot-worker
journalctl -u cloudpilot-telegram -f
```

6. Confirm with `/start`, `/help`, `/org` in your chat. `/org` is the honest signal: it only
   reports measured 30-day evidence, so on a fresh install it will show zeros and rising
   numbers as work completes.

## Why long polling is the right mode here

Long polling needs only outbound HTTPS. No public port, no domain, no TLS certificate, and
nothing to open on the firewall. A webhook would require a public reverse proxy and a valid
certificate on port 443 — strictly more work and strictly more attack surface, for no gain.
