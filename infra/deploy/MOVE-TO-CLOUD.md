# Move the whole organization to a free always-on cloud VM

This is the complete lift-and-shift. After it, CloudPilot runs on a host that stays on when
your laptop is closed, and nothing you have built here is lost: the owner UUID, the ten-agent
workforce, the task history, approvals and durable memory all move with it.

Two facts shape the plan:

- **Only you can create the VM.** Oracle Cloud Always Free needs your account (and a card for
  identity verification, which is not charged). No tool on this machine can create it for you.
- **AppDeploy cannot host this.** Its deploy API is OAuth-bound to your account, its free tier
  is "free to try under fair use" rather than an always-on guarantee, and the URL you already
  have there serves a static shell with no server. Oracle Always Free or a Google Cloud
  `e2-micro` are the two genuinely free, indefinite, always-on options that can run a worker
  plus PostgreSQL plus a Docker sandbox.

## Step 1 — Dump the live state (already done and verified)

```bash
# From this machine, against the running stack:
node infra/deploy/transfer-database.mjs \
  --source-container cloudpilot-postgres-1 \
  --dump-path ./cloudpilot-dump.sql --keep-dump \
  --source "$SOURCE_DATABASE_URL" --target "postgres://unused"
```

I produced exactly this dump and verified it: **34 tables, 0 mismatches, identical owner UUID**
(`5e3b05a4-a6d9-448f-bd37-121efbde4ead`) between the live laptop database and a freshly
restored one. You need to re-run it before you shut down, so it is current.

The dump contains no credentials. CloudPilot stores no secrets in PostgreSQL.

## Step 2 — Create the Oracle Cloud Always Free VM

Ubuntu 24.04, shape `VM.Standard.A1.Flex` (Arm, up to 24 GB RAM) or `VM.Standard.E2.1.Micro`.
In the Oracle console, confirm the instance shows **Always Free** — a paid shape is charged
silently. Add an ingress rule for TCP/22 from your IP only.

## Step 3 — One command installs and restores everything

```bash
ssh -i <key> ubuntu@<public-ip>
# move the dump up
scp -i <key> ./cloudpilot-dump.sql ubuntu@<public-ip>:/home/ubuntu/

sudo apt-get install -y git
git clone -b main --single-branch https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot.git
cd cloudpilot

# Writes the bot token into a root-only file without it entering your shell history:
sudo tee /etc/cloudpilot-telegram.env >/dev/null <<'EOF'
TELEGRAM_BOT_TOKEN=<paste from @BotFather>
TELEGRAM_ALLOWED_USER_IDS=8593447241
EOF
sudo chmod 0600 /etc/cloudpilot-telegram.env

sudo RESTORE_DUMP=/home/ubuntu/cloudpilot-dump.sql \
     EXTRA_ENV_FILE=/etc/cloudpilot-telegram.env \
     bash infra/deploy/install-free-vm.sh
```

The installer provisions Docker and Node 22, syncs the repository, builds, installs the
hardened systemd units, creates PostgreSQL, **restores your dump**, merges the Telegram
credentials, applies a default-deny firewall that allows outbound HTTPS, adds swap, and
leaves everything enabled at boot.

## Step 4 — Bootstrap the owner and verify

```bash
sudo -u cloudpilot DATABASE_URL=... CLOUDPILOT_OWNER_SUBJECT='telegram:8593447241' \
  node dist/apps/control-plane/src/bootstrap-owner.js
sudo node infra/deploy/cloudpilot-doctor.mjs --env-file /etc/cloudpilot/cloudpilot.env --strict
sudo systemctl start cloudpilot-api cloudpilot-scheduler cloudpilot-telegram cloudpilot-worker
journalctl -u cloudpilot-telegram -f
```

Then send `/start`, `/help` and `/org` to `@CloudPilot_kk_bot`.

## Step 5 — Retire the laptop deployment

```bash
# on this machine
docker compose -f infra/deploy/docker-compose.yml down -v
```

Do this **after** the VM answers. Two bots polling with the same token conflict: the
advisory lock in the Telegram transport is per-database, so the local and remote instances
would both try to own the bot, and Telegram serves one of them arbitrarily.

## What stays true after the move

- `TELEGRAM_ALLOWED_USER_IDS=8593447241` is the only chat that can command the bot.
- The transport clears any webhook left by the stale AppDeploy deployment on every startup,
  so a hijacked webhook becomes a startup failure you can see, not a silent outage.
- Long polling needs only outbound HTTPS: no public port, no domain, no certificate.
- The dashboard stays on `127.0.0.1:8787` on the VM. To use it from your browser over the
  public internet, proxy it through the same TLS terminator documented in the runbook — the
  dashboard's CSP only allows its own origin, so it must be served from the host you reach
  it through.
