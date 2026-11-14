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
- Production Worker name, D1 identity, environment, and persistent runtime-switch checks.
- Cloudflare production account/token identity verification.
- Post-deployment production health, readiness, and ON-switch checks.

A production release must preserve the owner-requested runtime, planning, chat, and execution switches as `true`. A later code change that turns one off must fail the release tests and deployment gate.

## Required GitHub configuration

### `cloudpilot-production`

- Configure required reviewers / deployment protection rules.
- Restrict deployment branches to `main` only.
- Secret `CLOUDFLARE_API_TOKEN`: production-scoped token with the D1 migration permissions required by the workflow.
- Secret `CLOUDFLARE_WORKERS_DEPLOY_TOKEN`: separate production-scoped token with Account > Workers Scripts > Write permission.
- Production URL: `https://cloudpilot-edge.himaneeshreddyk.workers.dev`.

The workflow verifies token identity before migrations and deployment. A successful `wrangler whoami` alone is not evidence that Worker version upload permission is available.

## Production runtime switches and provider eligibility

The owner-requested production switches are **persistently ON** in source-controlled production configuration:
- `CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED=true`
- `CLOUDPILOT_MODEL_PLANNING_ENABLED=true`
- `NVIDIA_NIM_PLANNING_ENABLED=true`
- `CLOUDPILOT_AGENT_EXECUTION_ENABLED=true`
- `CLOUDPILOT_MODEL_EXECUTION_ENABLED=true`
- `CLOUDPILOT_MODEL_CHAT_ENABLED=true`
- `NVIDIA_NIM_EXECUTION_ENABLED=true`

The production D1 owner runtime-control row is also set to `enabled=1`. Production release checks enforce these settings on every push to `main`; they are not temporary dashboard toggles.

**Selected production provider: Anthropic Claude Sonnet 5.5.** The production model adapter is registered and source control selects `CLOUDPILOT_MODEL_PROVIDER=anthropic` and `CLOUDPILOT_MODEL_ID=claude-sonnet-5-5`. The selection is deployed, but inference remains fail-closed until the protected `ANTHROPIC_API_KEY` and `ANTHROPIC_BILLING_AND_TERMS_ATTESTED` Worker secrets are present. The attestation secret must contain the exact value `ANTHROPIC_COMMERCIAL_PRODUCTION_CONFIRMED_V1` and may be created only after the owner has personally accepted Anthropic's Commercial Terms and completed Console billing setup. This is an explicit owner attestation; CloudPilot cannot inspect the terms click or independently verify the account's billing balance.

**Anthropic spend controls:** CloudPilot reserves estimated cost before each request, settles against the API's reported token usage, uses no automatic retry, and retains reservations after ambiguous failures. Default limits are 25 requests/day, 40,000 reserved tokens/day, 16,000 UTF-8 input bytes/request, 4,096 output tokens/request, 100 requests/month, and **$5 USD/month**. The application hard ceiling is $25/month. The owner must also set Anthropic Console's organization monthly spend limit to $5 or less; the provider account limit is independent of CloudPilot's D1 ledger. Pricing is pinned in the adapter at $2 per million input tokens and $10 per million output tokens for Claude Sonnet 5.5; review official pricing before raising limits.

Create the API key in the Anthropic Console, then store both values as Cloudflare Worker secrets for `cloudpilot-edge` (Settings → Variables and Secrets → Secrets). Never put either value in Git, GitHub workflow variables, logs, or this chat. The source-controlled production TOML deliberately excludes both secrets so future deployments cannot overwrite them.

NVIDIA API Catalog / Developer Program preview credentials remain development/testing only and must not be treated as a production entitlement. Cloudflare is infrastructure only; Cloudflare-hosted models remain prohibited.

The runtime must continue enforcing owner approval, immutable per-step action-hash approval, lease/replay protections, integration lifecycle protections, and persisted evaluator evidence. Enabling persistent switches does not authorize bypassing per-task/per-step approvals or protected-integration restrictions.

Cloudflare is used as infrastructure only. Cloudflare-hosted inference models are not permitted. External inference providers may be used subject to their current production terms, entitlements, and budget controls.

## Operational requirements

- Verify Cloudflare account plan and quota headroom before production resource changes.
- Maintain encrypted, off-database backups and perform isolated restore drills. A backup artifact is not accepted until restoration is verified.
- Rotate any previously exposed production Telegram credential before enabling production Telegram traffic.
- Keep production D1 migrations forward-only and reviewed. Do not run destructive migrations or mutate production data outside an approved release/operations procedure.
- If post-deploy health or readiness fails, stop further releases, inspect the deployed version and logs, and use the reviewed rollback procedure. Do not silently retry a failed side effect.
- Keep the owner-requested runtime switches ON across releases, but never represent an unconfigured or ineligible provider as usable and never bypass provider eligibility to make a readiness check pass.

## Scope of this policy

This policy removes staging as a deployment/release layer. Historical staging workflow records and isolated resources may remain in repository history or the Cloudflare account, but they are not part of CloudPilot's supported release process and must not be used as a prerequisite, promotion target, or execution environment. Do not delete existing Cloudflare resources as part of a code release; any resource teardown requires a separate inventory and explicit owner authorization.
