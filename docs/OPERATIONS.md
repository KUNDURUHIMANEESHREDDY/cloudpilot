# Operations and recovery runbook

## Current status
This is the target runbook. Provider health persistence and agent execution-reliability metrics are implemented in code. Encrypted PostgreSQL backup/restore scripts and an Nginx ingress template are committed, but backups are not scheduled, no real restore drill has run, and ingress is not deployed. A dedicated Linux worker installer and hardened systemd unit files are committed, but the registered remote machine is offline and no Linux host has been provisioned. Persistent production workers and alert delivery remain unverified; do not treat these procedures as evidence of deployed operations.

## Dedicated Linux worker installation
Follow [the dedicated Linux worker runbook](../infra/worker/README.md). The installer is committed but has not been run because the registered remote machine is offline. It requires a committed dependency lockfile and secure host configuration before it can apply migrations or start services.

## Service checks
- Liveness: `GET /health/live` confirms only that the process responds.
- Control-plane readiness: `/health/ready` verifies PostgreSQL connectivity and the core schema only. It does not establish worker, provider, scheduler, Telegram or WhatsApp readiness; an aggregate full-platform readiness check remains unimplemented.
- Provider check: inspect persisted `provider_health` observations and in-memory provider circuit state through the operations agent. Use a low-cost/no-cost authenticated health request only after spend authorization; never send paid test traffic.
- Agent reliability: inspect the operations report's 30-day finalized-step success rate, successful latency, approval waits, open attempts and sample confidence. These metrics do not measure semantic output quality.

## Worker recovery
1. Detect expired task leases.
2. Confirm no external side effect is still in progress.
3. Reconcile idempotency keys and external operation IDs.
4. Requeue only retryable tasks within retry/deadline budgets.
5. Move exhausted tasks to a dead-letter state and alert the owner.
6. Preserve the complete event and audit trail.

## Incident severity
- SEV-1: credential exposure, unauthorized write/deploy, confirmed spend-policy bypass, loss of durable data.
- SEV-2: orchestrator/worker outage, repeated webhook compromise signals, failed backups, corrupted task state.
- SEV-3: provider degradation, delayed scheduled research, noncritical channel failures.

## Backup and restore
Backups must be encrypted, access-restricted, retained under a documented policy, and tested by restoring into an isolated environment. The committed scripts are `bash infra/scripts/backup-postgres.sh` and `bash infra/scripts/restore-postgres.sh`; see [infra/scripts/README.md](../infra/scripts/README.md) for required `age` keys, retention settings and the destructive restore acknowledgement. A backup is not accepted until a real restore verification succeeds. Never place backup keys in the repository.

## Rollback
Deployments require a known-good artifact, migration compatibility assessment, owner approval for production rollback, and post-rollback health verification. Database rollback must use forward repair when destructive reverse migration would lose data.

## Public ingress
Keep the control plane on `127.0.0.1:8787` and the WhatsApp webhook on `127.0.0.1:3001`. Use the Nginx template in `infra/nginx/cloudpilot.conf.example` for TLS termination, rate limits and restricted health routes. Firewall direct access to 8787/3001; expose only 80/443. Configure a real domain and certificate before enabling public traffic.

## Cost incident
Immediately disable provider dispatch, preserve request and ledger evidence, verify account usage out-of-band, and do not re-enable until the zero-spend control is independently tested.
