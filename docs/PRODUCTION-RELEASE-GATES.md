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

Create/configure these GitHub Environments:

### `cloudpilot-staging`
- Secret: `CLOUDFLARE_API_TOKEN` (scoped to staging Worker, D1 and queue resources only).
- Staging URL is fixed to `https://cloudpilot-edge-staging.himaneeshreddyk.workers.dev`.

### `cloudpilot-production`
- Secret: `CLOUDFLARE_API_TOKEN` (production-scoped token; do not reuse a broad account token).
- Production URL is fixed to `https://cloudpilot-edge.himaneeshreddyk.workers.dev`.
- Configure required reviewers / deployment protection rules. Do not allow self-approval if the GitHub plan/settings support that control.
- Restrict deployment branches to `main`.

The workflow file cannot create GitHub Environment protection rules or secrets. Production remains blocked until the environment is configured.

## Release procedure

1. Merge the workforce hardening PR after its checks pass.
2. Merge the release-gate PR after its checks pass.
3. Deploy staging manually and verify migrations, Telegram task intake, approval gates, job recovery and the live `/ready` endpoint.
4. Verify the production environment's required reviewers and secrets.
5. Run **CloudPilot Production Deploy** from `main`; type `DEPLOY`.
6. The workflow reruns all CI/security gates and checks staging health/readiness.
7. GitHub then pauses at the protected `cloudpilot-production` environment for human approval.
8. After approval only, production D1 migrations and Worker deployment run; health/readiness are checked again.

Any failed gate stops the workflow. No production deployment is run by push, PR merge, or staging deployment.

## Safety invariants

- Cloudflare Free / ₹0 spend ceiling remains mandatory; no paid service is provisioned by these workflows.
- NVIDIA inference stays fail-closed: `NVIDIA_NIM_EXECUTION_ENABLED=false` and no free-tier verification timestamp is configured. This release pipeline does not enable inference or configure a paid fallback.
- Production Worker is not touched by CI or staging deployment.
- A production deploy requires both typed dispatch confirmation and GitHub Environment approval.
- A post-deploy readiness failure is a release incident; use the existing Cloudflare Worker rollback procedure and investigate before retrying.

## Limits

The automated secret scan is a guardrail, not a substitute for a dedicated secret scanner or Cloudflare secret inventory review. Dependency audit needs registry access. Staging readiness must represent the full runtime integration and not a synthetic health response. Database backups/restore and a rollback rehearsal remain explicit operational acceptance items.

## Live release blockers verified on 2026-11-09

The source-level gates are merged and CI is green, but the live Cloudflare runtime is not production-ready:

- The `cloudpilot-edge-staging` Worker does not exist yet. The staging D1 database contains no application migrations, and the staging queues have no Worker producer or consumer.
- The first staging workflow preflight stopped before any migration or deployment because `CLOUDFLARE_API_TOKEN` is not configured in the `cloudpilot-staging` GitHub Environment. Add it there; never paste the token into chat or commit it.
- Production D1 is missing the `agent_memory`, `task_memory`, `orchestrator_jobs` and `orchestrator_events` tables and the Telegram planner bridge columns. The production Worker also has no `CLOUDPILOT_PIPELINE_URL`, `CLOUDPILOT_PIPELINE_API_TOKEN` or `CLOUDPILOT_PIPELINE_APPROVAL_TOKEN` binding, so `/ready` cannot pass.
- The Node control plane's HTTPS endpoint and PostgreSQL-backed readiness have not been verified. A Cloudflare edge Worker is not a substitute for the long-running Node control plane, persistent PostgreSQL, worker and scheduler.
- The live Worker metadata currently reports `CLOUDPILOT_ENV=preview` and `NVIDIA_NIM_EXECUTION_ENABLED=true`. The NIM adapter still rejects inference because `NVIDIA_NIM_FREE_TIER_VERIFIED_AT` is absent. The production Wrangler config now explicitly sets `NVIDIA_NIM_EXECUTION_ENABLED=false` for the next approved deployment; no inference activation is authorized.
- A Telegram bot token was exposed in an earlier chat message, and the connected AppDeploy Telegram diagnostic currently reports `Unauthorized`. Revoke/rotate that bot token through BotFather and update the Cloudflare secret before enabling Telegram traffic. Use a separate staging bot for staging acceptance.
- Cloudflare billing-plan eligibility has not been independently verified through the connected account API. Do not claim the ₹0/no-card condition is certified until checked in the dashboard.

### Required before staging can pass

1. Add a least-privilege Cloudflare API token as the `CLOUDFLARE_API_TOKEN` secret in the `cloudpilot-staging` GitHub Environment. Required account permissions cover Worker script deployment, D1 migration and Queue configuration.
2. Provision and verify the HTTPS Node control-plane service with persistent PostgreSQL; configure the staging pipeline URL and separate API/approval credentials without reusing production secrets.
3. Configure a dedicated staging Telegram bot and its token/webhook secret. Do not point the production bot webhook at staging.
4. Re-run **CloudPilot Staging Deploy** manually. Require successful migration, deployment, `/health`, `/ready`, task intake, approval/rejection, queue retry and persisted recovery tests.

Production remains blocked until those staging checks pass, the production Telegram credential is rotated, the production environment has its own scoped Cloudflare token and required reviewers, and the live billing plan is confirmed.