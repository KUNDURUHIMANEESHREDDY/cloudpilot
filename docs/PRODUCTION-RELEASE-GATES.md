# Production release gates

CloudPilot production releases are deliberately manual and approval-gated. A green build alone is not production authorization.

## Automated gates

The pull-request CI workflow runs:
- TypeScript build and unit/regression tests, including workforce planner, coordinator, approval and persisted-plan recovery coverage.
- Cloudflare migration and NVIDIA inference fail-closed tests.
- pnpm dependency audit (high and critical findings fail).
- Tracked-file secret-pattern scan (secret values are never printed).
- Operational shell-script syntax checks.

The production workflow repeats the build, tests, dependency audit and secret scan on `main`, then requires both staging `/health` and `/ready` endpoints to report healthy before it can request production approval.

## Required GitHub configuration

### `cloudpilot-staging`
- Secret: `CLOUDFLARE_API_TOKEN`, scoped to staging Worker, D1 and queue resources only.
- Staging URL: `https://cloudpilot-edge-staging.himaneeshreddyk.workers.dev`.

### `cloudpilot-production`
- Secret: `CLOUDFLARE_API_TOKEN`, production-scoped; do not reuse a broad account token.
- Production URL: `https://cloudpilot-edge.himaneeshreddyk.workers.dev`.
- Configure required reviewers / deployment protection rules and restrict deployment branches to `main`.

The workflow cannot create GitHub Environment protection rules or secrets. Production remains blocked until the environment is configured.

## Release procedure

1. Merge the workforce hardening PR after its checks pass.
2. Merge the release-gate PR after its checks pass.
3. Deploy staging manually and verify migrations, Telegram task intake, approval gates, job recovery and live readiness.
4. Verify production environment reviewers and secrets.
5. Run **CloudPilot Production Deploy** from `main`; type `DEPLOY`.
6. The workflow reruns CI/security gates and checks staging health/readiness.
7. GitHub pauses at the protected `cloudpilot-production` environment for human approval.
8. Only after approval do production D1 migrations and Worker deployment run; health/readiness are checked again.

Any failed gate stops the workflow. No production deployment is run by push, PR merge or staging deployment.

## Safety invariants

- Cloudflare Free / ₹0 spend ceiling remains mandatory; no paid service is provisioned by these workflows.
- NVIDIA inference stays fail-closed: `NVIDIA_NIM_EXECUTION_ENABLED=false` and no free-tier verification timestamp is configured. No paid fallback is configured.
- Production Worker is not touched by CI or staging deployment.
- Production deploy requires typed dispatch confirmation and GitHub Environment approval.
- A post-deploy readiness failure is a release incident; use the reviewed rollback procedure and investigate before retrying.

## Live staging result — 2026-11-09

The first credentialed staging deployment completed its build, workforce, security and regression gates, applied all eight D1 migrations, and deployed the isolated staging Worker. The deployment evidence is [GitHub Actions run #42638806867](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42638806867), attempt 2.

Verified from that run:
- `CLOUDFLARE_API_TOKEN` was available to the `cloudpilot-staging` environment; the staging preflight passed.
- All migrations `0001` through `0008` applied to D1 database `cloudpilot-staging` (ID `2d9e4f2f-2f3c-4f50-93d1-eed89890f80e`).
- Worker `cloudpilot-edge-staging` deployed successfully as version `19112bf2-8b25-4655-a5b8-83421abbeb17`.
- Cloudflare confirmed the staging queue producer and consumer bindings.
- `/health` passed. `/ready` returned HTTP 503 with a generic not-ready response; the deployment correctly failed closed. No production resource was changed.

### Remaining staging blockers

The current Worker implementation's `/ready` gate requires:
1. Staging-only `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` for a dedicated staging bot.
2. A reachable HTTPS control-plane URL with healthy PostgreSQL schema readiness.
3. Separate staging `CLOUDPILOT_PIPELINE_API_TOKEN` and `CLOUDPILOT_PIPELINE_APPROVAL_TOKEN` credentials.
4. The already-applied D1 bridge schema and all required tables.

Do not use the exposed/old production Telegram bot token for staging. Rotate it through BotFather before production Telegram traffic is re-enabled. Do not reuse production pipeline credentials in staging.

The longer-term Cloudflare-native D1 planner is specified in ADR-0006; it must pass parity tests for task creation, approvals, idempotency, retries, recovery and audit semantics before replacing the transitional Node/PostgreSQL bridge. Do not bypass the existing readiness gate by making it report success without these dependencies.

## Remaining production blockers

- Staging integration acceptance is incomplete: task intake, approve/reject, queue retry, persisted recovery and dedicated staging Telegram webhook have not been demonstrated live.
- Production D1 migration and Worker deployment have not been performed. Production runtime still requires its own verified readiness and configuration.
- Production Telegram credential must be rotated and stored securely.
- Production environment must have its own scoped Cloudflare token and required reviewers.
- Cloudflare Free/no-card eligibility and current quota headroom must be verified in the dashboard; the API connection cannot independently attest billing state.
- Backup/restore and rollback rehearsal remain mandatory.

Production remains blocked until every staging and production requirement above is satisfied. NVIDIA inference remains disabled until its zero-cost entitlement is independently verified.
