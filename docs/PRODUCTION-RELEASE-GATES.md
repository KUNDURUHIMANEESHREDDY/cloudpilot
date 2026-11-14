# Production release policy

CloudPilot has one deployment environment: **production**. The protected `main` branch is the sole source of production releases. There is no staging environment, staging Worker, staging database, staging queue, or staging acceptance step in the release path.

## Release flow

1. Work is integrated into `main`; `main` is the production candidate and source of truth.
2. Every push to `main` starts the production deployment workflow. A manual rerun is also available from `main` and requires the exact confirmation `DEPLOY`.
3. Before any production mutation, the workflow checks out the pushed `main` commit and runs the full build, regression suite, Cloudflare safety suite, dependency audit, secret scan, and production-resource identity checks.
4. The workflow uploads the exact Worker version as a preflight, verifies the production-scoped Cloudflare token, and applies only reviewed migrations from the repository's production migration directory.
5. GitHub pauses at the protected `cloudpilot-production` environment for its configured human approval.
6. After approval, the workflow deploys the already-uploaded Worker version to 100% production traffic and verifies production `/health` and `/ready`.

A failed check stops the release. No alternate environment is used to validate or promote a release. Production is deployed from the exact commit on `main`, not from a feature branch or a separately maintained release branch.

## Automated gates

The production workflow repeats these checks on every `main` push:
- TypeScript build and unit/regression tests.
- Cloudflare Worker, D1-native planner, orchestration, and inference fail-closed tests.
- High/critical dependency vulnerability audit.
- Tracked-file secret-pattern scan.
- Production Worker name, D1 identity, environment, and runtime safety-lock checks.
- Cloudflare production account/token identity verification.
- Post-deployment production health and readiness checks.

## Required GitHub configuration

### `cloudpilot-production`

- Configure required reviewers / deployment protection rules.
- Restrict deployment branches to `main` only.
- Secret `CLOUDFLARE_API_TOKEN`: production-scoped token with the D1 migration permissions required by the workflow.
- Secret `CLOUDFLARE_WORKERS_DEPLOY_TOKEN`: separate production-scoped token with Account > Workers Scripts > Write permission.
- Production URL: `https://cloudpilot-edge.himaneeshreddyk.workers.dev`.

The workflow verifies token identity before migrations and deployment. A successful `wrangler whoami` alone is not evidence that Worker version upload permission is available.

## Production runtime safety

Deployment and autonomous execution are separate controls. A successful production release does not authorize model inference or agent execution.

Keep these production flags disabled until the owner verifies the external provider's applicable production entitlement, configures a valid provider credential and budget guard, and explicitly authorizes a controlled production acceptance:
- `CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED=false`
- `NVIDIA_NIM_PLANNING_ENABLED=false`
- `CLOUDPILOT_AGENT_EXECUTION_ENABLED=false`
- `NVIDIA_NIM_EXECUTION_ENABLED=false`

The runtime must additionally enforce owner approval, immutable per-step action-hash approval, lease/replay protections, and persisted evaluator evidence. A healthy Worker or `/ready` response is not proof of successful inference or autonomous execution.

Cloudflare is used as infrastructure only. Cloudflare-hosted inference models are not permitted. External inference providers may be used subject to their current terms, entitlements, and budget controls.

## Operational requirements

- Verify Cloudflare account plan and quota headroom before production resource changes.
- Maintain encrypted, off-database backups and perform isolated restore drills. A backup artifact is not accepted until restoration is verified.
- Rotate any previously exposed production Telegram credential before enabling production Telegram traffic.
- Keep production D1 migrations forward-only and reviewed. Do not run destructive migrations or mutate production data outside an approved release/operations procedure.
- If post-deploy health or readiness fails, stop further releases, inspect the deployed version and logs, and use the reviewed rollback procedure. Do not silently retry a failed side effect.
- Never enable inference or agent execution merely to make a deployment check pass.

## Scope of this policy

This policy removes staging as a deployment/release layer. Historical staging workflow records and isolated resources may remain in repository history or the Cloudflare account, but they are not part of CloudPilot's supported release process and must not be used as a prerequisite, promotion target, or execution environment. Do not delete existing Cloudflare resources as part of a code release; any resource teardown requires a separate inventory and explicit owner authorization.
