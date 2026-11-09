# Production release gates

CloudPilot production releases are deliberately manual and approval-gated. A green build alone is not production authorization.

## Automated gates

The pull-request CI workflow runs:
- TypeScript build and unit/regression tests, including workforce planner, coordinator, approval and persisted-plan recovery coverage.
- Cloudflare migration, Worker, D1-native planner and NVIDIA inference fail-closed tests.
- pnpm dependency audit (high and critical findings fail).
- Tracked-file secret-pattern scan (secret values are never printed).
- Operational shell-script syntax checks.

The production workflow repeats build, tests, dependency audit and secret scan on `main`, then requires both staging `/health` and `/ready` endpoints to report healthy before production approval can be requested.

## Planner architecture

- Staging selects `CLOUDPILOT_PLANNER_MODE=d1-native`. D1 stores tasks, deterministic draft plans, owner-scoped expiring approvals, task/run events, memory snapshots and blocked orchestration jobs.
- Staging `/ready` validates the local D1 schema; it no longer depends on a Node/PostgreSQL control-plane endpoint or pipeline credentials.
- `/task`, `/approvals`, `/approve` and `/reject` use the D1-native path in staging. Approval decisions are guarded and persisted in a D1 batch.
- An approved task remains `awaiting_provider`. No execution is dispatched while inference is disabled. The deterministic planner creates reviewable task steps; it is not an LLM planner.
- Production remains on its existing authenticated planner bridge until staging parity, recovery and operational acceptance are proven. The staging mode flag is not set in production configuration.

## Required GitHub configuration

### `cloudpilot-staging`
- Secret: `CLOUDFLARE_API_TOKEN`, scoped to staging Worker, D1 and queue resources only.
- Staging URL: `https://cloudpilot-edge-staging.himaneeshreddyk.workers.dev`.
- Environment secrets: `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` for a dedicated staging bot. The staging workflow installs these as Cloudflare Worker secrets after deploying the Worker; `TELEGRAM_OWNER_ID` is already a non-secret staging var.

### `cloudpilot-production`
- Secret: `CLOUDFLARE_API_TOKEN`, production-scoped; do not reuse a broad account token.
- Production URL: `https://cloudpilot-edge.himaneeshreddyk.workers.dev`.
- Configure required reviewers / deployment protection rules and restrict deployment branches to `main`.

The workflow cannot create GitHub Environment protection rules or secrets. Production remains blocked until the environment is configured.

## Release procedure

1. Merge workforce hardening and release-gate changes only after CI passes.
2. Deploy staging manually and verify migrations, Telegram task intake, task creation, approval/rejection, duplicate webhook idempotency, approval expiry, queue retry, persisted recovery and live readiness.
3. Verify production environment reviewers and production-scoped secrets.
4. Verify Cloudflare Free plan and quota headroom in the dashboard.
5. Run **CloudPilot Production Deploy** from `main`; type `DEPLOY`.
6. The workflow reruns CI/security gates and checks staging health/readiness.
7. GitHub pauses at the protected `cloudpilot-production` environment for human approval.
8. Only after approval do production D1 migrations and Worker deployment run; health/readiness are checked again.

Any failed gate stops the workflow. No production deployment is run by push, PR merge or staging deployment.

## Safety invariants

- Cloudflare Free / ₹0 spend ceiling remains mandatory; no paid service is provisioned by these workflows.
- NVIDIA inference stays fail-closed: `NVIDIA_NIM_EXECUTION_ENABLED=false`, no inference binding in staging, and no free-tier verification timestamp is configured. No paid fallback is configured.
- Production Worker, D1 database and queues are not touched by CI or staging deployment.
- Production deploy requires typed dispatch confirmation and GitHub Environment approval.
- A post-deploy readiness failure is a release incident; use the reviewed rollback procedure and investigate before retrying.

## Verified deployment history — 2026-11-09

### Existing staging deployment

The first credentialed staging deployment completed its build, workforce, security and regression gates, applied migrations `0001` through `0008`, and deployed the isolated staging Worker. Evidence: [GitHub Actions run #42638806867](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42638806867), attempt 2.

- Staging D1: `cloudpilot-staging` (`2d9e4f2f-2f3c-4f50-93d1-eed89890f80e`).
- Staging Worker: `cloudpilot-edge-staging`, version `19112bf2-8b25-4655-a5b8-83421abbeb17`.
- `/health` passed; `/ready` returned HTTP 503 because the prior transitional bridge required external pipeline dependencies.
- No production resource was changed.

### D1-native planner implementation

PR #13 merged the D1-native task planner and approval workflow. Its PR CI and post-merge `main` CI passed, including build/regression, Cloudflare tests, dependency audit, secret scan and operational shell checks. Evidence: [PR #13](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/pull/13), [PR CI run #42641853299](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42641853299), [main CI run #42642050505](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42642050505).

The D1-native code and migration `0009_d1_native_approvals.sql` are merged but have **not yet been deployed to staging**. The next staging deployment must apply migration 0009 and publish the new Worker version.

### Remaining staging blockers

1. Run the manual **CloudPilot Staging Deploy** workflow from `main` to apply migration 0009 and deploy the D1-native Worker.
2. Add a dedicated staging Telegram bot's `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` to the `cloudpilot-staging` GitHub environment. Do not reuse production credentials.
3. Register the staging webhook only after the staging secrets and readiness checks are configured.
4. Exercise task creation, approval, rejection, duplicate delivery, approval expiry, queue retry and recovery against staging D1. Approval must never dispatch inference while the provider is locked.

The old external Node/PostgreSQL planner endpoint and staging pipeline API/approval credentials are no longer prerequisites for the D1-native staging mode.

Do not use the previously exposed production Telegram bot token. Rotate it through BotFather before production Telegram traffic is re-enabled.

## Remaining production blockers

- D1-native staging deployment and live integration acceptance are incomplete.
- Production remains on the legacy planner bridge; D1-native cutover requires explicit parity and rollback evidence.
- Production Telegram credential must be rotated and stored securely.
- Production environment must have its own scoped Cloudflare token and required reviewers.
- Cloudflare Free/no-card eligibility and current quota headroom must be verified in the dashboard; the API connection cannot independently attest billing state.
- Backup/restore and rollback rehearsal remain mandatory.

Production remains blocked until every staging and production requirement above is satisfied. NVIDIA inference remains disabled until its zero-cost entitlement is independently verified.

### Staging deployment head audit — 9 November 2026, 23:39 IST

The successful staging run [#42662283098](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42662283098) used source head `db322b1fa97abdf7f1a61892eacbc5cb20937671`. That commit is an ancestor of current `main`, but it predates the D1-native planner merge commit `e97b80103b2c7d97d04a090763de281a8044ab69` for PR #13. Therefore the successful run does **not** verify migration `0009_d1_native_approvals.sql`, the D1-native approval workflow, or the current Worker source.

Current `main` is `8a1e725f1ba848c1ae18116a0cd4ba8eed56434b`; exact-head CI [#42669451433](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42669451433) passed. This is source/CI evidence only. A new staging dispatch from current `main`, migration-history verification for 0009, deployed `/health` and `/ready`, and live Telegram lifecycle acceptance remain outstanding. No production resource was touched.