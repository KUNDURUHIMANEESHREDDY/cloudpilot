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

### Repository variable
- `CLOUDFLARE_STAGING_BASE_URL` (HTTPS base URL for the isolated staging Worker, without a trailing slash). It must be a repository-level variable because both the staging workflow and the production preflight consume it.

### `cloudpilot-staging`
- Secret: `CLOUDFLARE_API_TOKEN` (scoped to staging Worker, D1 and queue resources only).

### `cloudpilot-production`
- Secret: `CLOUDFLARE_API_TOKEN` (production-scoped token; do not reuse a broad account token).
- Variable: `CLOUDFLARE_PRODUCTION_BASE_URL` (HTTPS base URL for the production Worker, without a trailing slash).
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
- NVIDIA inference stays fail-closed. This release pipeline does not enable inference or configure a paid fallback.
- Production Worker is not touched by CI or staging deployment.
- A production deploy requires both typed dispatch confirmation and GitHub Environment approval.
- A post-deploy readiness failure is a release incident; use the existing Cloudflare Worker rollback procedure and investigate before retrying.

## Limits

The automated secret scan is a guardrail, not a substitute for a dedicated secret scanner or Cloudflare secret inventory review. Dependency audit needs registry access. Staging readiness must represent the full runtime integration and not a synthetic health response. Database backups/restore and a rollback rehearsal remain explicit operational acceptance items.
