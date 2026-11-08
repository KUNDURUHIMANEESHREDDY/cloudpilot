# Operations and recovery runbook

## Current status
This is the target runbook. Production monitoring, persistent workers, backup jobs and alert delivery are not yet wired; do not treat these procedures as evidence of deployed operations.

## Service checks
- Liveness: `GET /health/live` confirms only that the process responds.
- Readiness: must verify PostgreSQL connectivity, migrations, queue availability, provider policy configuration, and critical channel configuration. Until implemented, readiness must remain false.
- Provider check: use a low-cost/no-cost authenticated health request only after spend authorization; never send paid test traffic.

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
Backups must be encrypted, access-restricted, retained under a documented policy, and tested by restoring into an isolated environment. A backup is not accepted until restore verification succeeds. Never place backup keys in the repository.

## Rollback
Deployments require a known-good artifact, migration compatibility assessment, owner approval for production rollback, and post-rollback health verification. Database rollback must use forward repair when destructive reverse migration would lose data.

## Cost incident
Immediately disable provider dispatch, preserve request and ledger evidence, verify account usage out-of-band, and do not re-enable until the zero-spend control is independently tested.
