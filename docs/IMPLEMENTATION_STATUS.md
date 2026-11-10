# Implementation status ledger

This ledger distinguishes committed code from verified runtime behavior. A file existing in GitHub does not mean its service is deployed or operational.

> Runtime boundary: AppDeploy remains a separate source of truth. Its original cron jobs and secret vault are not automatically connected to the GitHub-hosted Node control plane. A separate Cloudflare edge Worker now has its own Telegram secret bindings and a limited webhook/reply flow; it is not connected to the Node agent orchestration, PostgreSQL worker, or AppDeploy records.

| Capability | Code present | Runtime verified | Status |
|---|---:|---:|---|
| Private CloudPilot repository and single-main policy | Yes | Last fully code-verified main was `c8fd8b72046d5db0e2dcd937c502a8e4dec498a9`; this status-ledger edit is documentation-only. GitHub branch metadata lists `main`, `feat/nvidia-nim-orchestration`, and `fix/sandbox-require-rootless-docker-20261109`, all with `protected=false` | Governance blocker: two non-main branches remain and main has no branch protection; no branch was deleted or force-pushed |
| Architecture, threat model, data model and 11-stage roadmap | Yes | Design review pending | Drafted |
| TypeScript monorepo, compiled ESM services and migration runner | Yes | Latest exact-main GitHub Actions run [#42532271355](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42532271355) on `9c37aaf0c8b0fab9e1759925c805386e9184d910` executed the frozen install, shell validation, build, typecheck and test step successfully; earlier local suite recorded 58/58 tests | Hosted CI verified on main; runtime integrations remain unverified |
| Reproducible dependency lockfile | Yes: `pnpm-lock.yaml` committed | Generated with pnpm 10.0.0; `pnpm install --frozen-lockfile --ignore-scripts` passed locally | Verified and committed |
| Dedicated Linux worker provisioning | Yes: hardened systemd units, root-only environment file bootstrap, NIM model discovery, database migration/owner bootstrap and health-check installer; installer/runbook aligned to pnpm 10.0.0 | Connected remote device is Windows 11. WSL Ubuntu 26.04 is present but has no Linux Node/pnpm/PostgreSQL client; Docker Desktop daemon is stopped. No production database/NIM credentials or separate always-on Linux host are configured | Prepared; production installation blocked |
| PostgreSQL versioned migrations, bootstrap, durable tasks/events, leases and retries | Yes | No DATABASE_URL supplied; migrations not run | Implemented, unverified |
| Department-scoped task routing and persistent agent plans/step results | Yes | No live worker run | Implemented, unverified |
| Multi-agent DAG planner/coordinator and specialist role catalogue | Yes | Full local suite passed, including planner capability-grant validation, DAG ordering, resume behavior and lifecycle event tests; no live worker run | Code and unit tests verified locally; runtime unverified |
| Owner approvals, exact action binding, single-use consumption and worker resume | Yes | No live database/API run | Implemented, unverified |
| Capability-scoped tool gateway and audit records | Yes | No live tool calls | Implemented, unverified |
| Persistent owner memory and full-text search | Yes: local dependency-free 256-dimension feature-hashing embeddings stored in `memory_embeddings`, cosine retrieval in application code, and a relational knowledge graph (`memory_entities`, `memory_entity_links`) for durable facts and relationships | Memory search/write is registered through the shared tool gateway in tests; no live database, so retrieval quality and graph correctness are unverified | Implemented, unverified |
| NVIDIA NIM adapter, model discovery and monthly INR 0 quota guard | Yes | No NIM credentials or verified account entitlement | Code implemented, not activated |
| Provider failover | Router includes sequential no-cost fallback, per-provider circuit breaker, cooldown, half-open recovery and persisted provider-health observations; optional generic OpenAI-compatible secondary adapter is available | Seven router tests, four secondary-adapter tests and strict isolated type-check passed locally; only NIM is configured by default, secondary provider credentials/free-tier attestation are absent; full worker runtime not tested | Partial; adapter and resilience logic implemented, cross-provider runtime pending |
| GitHub App authentication and private repository allowlist | Yes | No App credentials or installation permissions | Code implemented, not activated |
| GitHub issues, file read/write, branches, PRs, reviews and guarded merges | Yes | No live GitHub App operation | Code implemented, not activated |
| Private project repository creation | Yes; deterministic per task | Requires GitHub App user access token with Repository creation: write and App installation access to new repos | Code implemented, not activated |
| Isolated coding workspace and secure test runner | Yes: digest-pinned Docker runner, mandatory rootless-daemon preflight before workspace creation, network disabled, read-only root filesystem, dropped capabilities, no-new-privileges, PID/memory/CPU/output/time limits, private ephemeral workspace and traversal checks; stdout+stderr share one aggregate `maxOutputBytes` budget | Rootless preflight helper and tests are present on main (`packages/sandbox/src/docker-runner.ts`, `tests/sandbox.test.js`); exact-main CI [#42612939828](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42612939828) passed. No live rootless Linux Docker daemon or digest-pinned integration fixture is available | Source and unit verification complete; effective host UID/GID mapping, workspace isolation, artifact collection and real Docker execution remain unverified |
| GitHub Actions execution | Push + workflow_dispatch on main; pnpm 10.0.0, Node 22, frozen lockfile, shell syntax, build, typecheck, unit tests and Cloudflare edge tests | Exact-main run [#42612939828](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42612939828) passed on `c8fd8b72046d5db0e2dcd937c502a8e4dec498a9`; build/typecheck/tests and Cloudflare suite (7/7) passed | Hosted CI verified on exact main head; branch protection/required CI enforcement still requires owner/admin action |
| Telegram-to-existing-planner bridge | Yes: authenticated Worker handoff, D1 linkage metadata, atomic PostgreSQL task + approval creation, and Telegram approve/reject commands | No verified staging control-plane HTTPS URL or staging-only API/approval credentials; staging D1 has no application tables; production D1 still lacks migration 0006 bridge columns | Source prepared; staging migration, deployment and end-to-end runtime acceptance blocked; production Worker untouched |
| Cloudflare edge runtime | Yes: `infra/cloudflare/src/index.mjs`, D1 migrations, Queue producer/consumer, owner-verified Telegram webhook/replies, Cron heartbeat, liveness `/health`, and source-only fail-closed `/ready` probe | Read-only Cloudflare D1 query found staging contains only `_cf_KV`; production retains application tables but `tasks` lacks the four 0006 pipeline columns. Both queries reported `rows_written=0` and `changed_db=false`. Staging Worker is not deployed; production Worker remains `cloudpilot-edge` | Static staging isolation tests and CI pass; remote migration, staging secrets, staging Worker, external `/ready`, queue retry/DLQ, and billing-plan API verification remain unverified |
| Tavily web search, evidence registry, citation validation and 90-point opportunity scoring | Yes | Requires free-plan API key and confirmed PAYG-disabled setting | Code implemented, not activated |
| Daily intelligence and 48-hour durable scheduler | Yes | Scheduler not deployed; intelligence requires Tavily; innovation requires GitHub repo creation token | Implemented, unverified |
| Project specification quality gate (90+, private, INR 0) | Yes | Full local suite passed, including the private-repository and zero-monthly-cost gate tests; no live project-generation run | Code and unit tests verified locally; runtime unverified |
| Innovation agent and private project scaffold pipeline | Yes | Requires NIM, Tavily, GitHub App and repository-creation credentials; generated code is not yet executed in a sandbox | Partial, not activated |
| Agent performance evaluation | Yes: per-step start/completion/failure/approval-wait events; 30-day success-rate, successful latency, open-attempt and confidence metrics | No live worker run; no agent output-quality benchmark or automated remediation | Partial; telemetry and scoring implemented |
| Dynamic agent creation and lifecycle management | Yes: durable `agents` registry with dynamic departments, least-privilege capability allowlists, safe automatic transitions (promotion, quarantine, disable) and approval-gated restoration/retirement | Registry and lifecycle unit-tested locally; no live worker or database run, so no dynamic agent has executed | Implemented, unverified |
| Self-evolution, sandboxed changes and rollback | Yes: 30-day measured health audit, schema-validated change sets confined to application/package/docs/test/migration paths, sandbox verification before apply, approval-gated apply and rollback, persisted commits and CI status | Five focused evolution schema/validation tests plus the full 58-test suite passed locally; no sandbox image, GitHub App token or database, so no proposal has been validated or applied | Implemented, unverified |
| Deployment dispatch, status and approval-gated rollback | Yes: digest-independent workflow re-dispatch pinned to a full 40-character commit SHA and environment input, workflow-run status reconciliation, and rollback that re-dispatches the last successful commit | Four deployment tests passed locally; no live GitHub Actions run | Implemented, unverified |
| Organisation cycle, notifications and incident handling | Yes: idempotent organisation cycle (operations findings, safe lifecycle transitions, security audit, condition-driven enqueues), durable notifications with surface-scoped claims and backoff, incident analysis with severity/status handling and owner ack for the local channel | Cycle idempotency, failure and enqueue tests plus notification dispatch tests passed locally; no live delivery through Telegram, WhatsApp or local surface | Implemented, unverified |
| Monitoring, backups, incident automation and provider failover | Operations executor reports task/approval/memory state, persisted provider health and live circuit status; `OperationsMonitor` snapshots task status, stale leases, queue age, deployments and notifications; encrypted PostgreSQL backup and guarded restore scripts are committed | Backup/restore shell flow checked with fake CLI tools only; no live database restore drill, scheduled backup, or alert delivery | Partial; monitoring and backup tooling foundation only |
| Telegram control channel | Yes: private-chat allowlist, long polling, persisted offsets, shared `ControlSurface` commands (/status /org /tasks /approvals /approve /reject /incidents /deployments /projects /reports /notifications) and notification dispatch for its own channel | Node control-plane Telegram delivery remains unverified and has no confirmed bot binding. A separate Cloudflare edge Worker has its own Telegram secret bindings and only limited owner-only `/start`, `/help`, `/status`, and receipt replies; it is not wired to `ControlSurface` or agent orchestration. | Implemented, unverified |
| WhatsApp Business Cloud API | Yes: signed webhook verification, sender allowlist, durable inbox, idempotent message intake, retry handling, the same shared command surface and notification dispatch | Two shared approval-header regression tests passed locally; no live webhook or Business Cloud API run | Implemented, unverified |
| Local and authenticated secure public ingress | Loopback-bound control plane and WhatsApp webhook defaults; Nginx TLS reverse-proxy template with API/webhook rate limits and health-path restrictions; the local channel is pull-based and only marked delivered after an authenticated owner ack | Nginx template syntax tested locally with temporary certificate; real domain, certificate, firewall and public host not configured | Ingress template validated; live runtime pending |
| Web dashboard | Yes: embedded dependency-free control centre served by the control plane at `/` and `/dashboard`, per-request CSP nonce, session-stored bearer token, separate approval credential field and decision buttons | Page served locally: HTTP 200, no nonce placeholder or template leakage remained, the inline script parses cleanly under `node --check`, Unlock executes under the strict CSP and the browser requests the exact `/v1` endpoints. All `/v1` reads returned 500 because no PostgreSQL instance is available locally, so no live data view is verified | Implemented; live data view unverified |

## Verification performed in the current build session

- Cloned the private repository using a single-branch clone; the checkout contains only `main`.
- Generated and committed `pnpm-lock.yaml` with the repository-pinned pnpm 10.0.0.
- `pnpm install --frozen-lockfile --ignore-scripts` passed locally.
- Full `pnpm test` passed locally: TypeScript project build succeeded and all 58/58 unit tests passed.
- Verified the control centre locally over loopback: `GET /` returned HTTP 200 with a per-request Content-Security-Policy nonce, no `__NONCE__` placeholder or template-expression leakage remained in the response, the extracted inline script passed `node --check`, and Unlock executed the script under the strict CSP with the browser then requesting the documented `/v1` endpoints. Those endpoints returned HTTP 500 because no PostgreSQL instance is listening locally.
- `node --check infra/scripts/worker-bootstrap.mjs` passed.
- Latest exact-main GitHub Actions run [#42532271355](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42532271355) on `9c37aaf0c8b0fab9e1759925c805386e9184d910` allocated a runner and passed all steps, including frozen dependency installation, shell validation, build, typecheck and tests. The earlier runner-allocation failure is historical; the latest run allocated the dedicated self-hosted runner and all verification steps passed. No spending limit was increased.
- Not verified: clean Linux shell-script execution on a supported worker, real PostgreSQL migrations, a live Docker daemon/image execution, NVIDIA NIM or secondary-provider calls, GitHub App operations, Telegram/WhatsApp delivery, scheduled backups, or production deployment. Docker Desktop is installed but its daemon is stopped and no PostgreSQL service is registered on this machine, so no database-backed endpoint, migration or authenticated dashboard view could be exercised. The Linux installer remains unrun.

## External inputs required

- Persistent PostgreSQL connection string, database owner bootstrap and `CLOUDPILOT_OWNER_ID`.
- NVIDIA NIM API key, model ID and current account-specific no-cost entitlement/quotas.
- Optional secondary OpenAI-compatible provider API key, `/v1` base URL, exact model ID, recent free-tier verification timestamp and independent monthly request/token caps; leave disabled unless billing terms are verified.
- GitHub App ID, installation ID, private key, least-privilege repository permissions and installation access to newly created repositories.
- GitHub App user access token with **Repository creation: write** permission, plus the expected GitHub owner. This token is used only for creating private repositories; it currently requires manual renewal when expired.
- Tavily free Researcher API key and confirmation that Pay As You Go is disabled.
- Telegram bot token and explicit owner user-ID allowlist.
- WhatsApp Business Cloud API app/phone-number credentials, webhook configuration and explicit sender allowlist.
- Deployment target with verified free-tier quotas, persistent storage, networking and always-on worker support.
- Dedicated Linux Docker host (rootless daemon preferred) with a pre-pulled, digest-pinned CloudPilot sandbox image; the runner deliberately uses --pull=never, a private ephemeral host workspace and network isolation. Docker shares the host kernel and is not a VM boundary.
- A dedicated durable backup directory/volume, PostgreSQL client tools, the `age` utility and an offline age private identity for restore drills.
- A domain, DNS, TLS certificate and host firewall/Nginx configuration for public ingress.

Also required by the code already committed: a digest-pinned, pre-pulled sandbox image (the runner uses `--pull=never`, so the image must exist on the Docker host), a `.github/workflows/cloudpilot-deploy.yml` workflow accepting the `environment` and `commit_sha` `workflow_dispatch` inputs, and `CLOUDPILOT_OWNER_ID` plus `CLOUDPILOT_CYCLE_INTERVAL_MS` for the scheduler and both channel transports.

Never put secret values in this ledger or Git history.

## Current operational safeguards

- No paid-provider fallback.
- NIM inference is blocked unless the no-cost entitlement and monthly caps are configured.
- Tavily uses Basic Search only, with an internal cap of 800 credits/month against its documented 1,000-credit free allowance. The worker requires an operator attestation that PAYG is disabled.
- New project repositories are private by default and deterministically named per task.
- The GitHub adapter rejects new branch creation, PR creation and PR merging against CloudPilot. Repository metadata nevertheless currently shows an unmerged five-commit sandbox branch in addition to `main`; the single-branch invariant is therefore not satisfied until the owner resolves that branch under repository policy.
- Sensitive CloudPilot main-branch writes, PR merges, deployments, destructive operations and permission changes are approval-gated.
- Project generation is not marked tested: the current innovation executor creates a documented private scaffold and CI workflow, but does not execute generated code in an isolated sandbox.
- Every agent shares one `ToolGateway`, so audit records, capability grants, approvals and secret screening are single-sourced. An agent whose capability grant is not fully registered is dropped from the executable workforce catalogue rather than executed with reduced permissions.
- Self-evolution changes are confined to application, package, documentation, test and migration paths; dependency manifests, lockfiles, CI permissions, credential files, key material and parent-directory traversal are rejected, each change set is schema- and secret-screened, and the workspace must pass the isolated sandbox verification before the change can be applied. Apply and rollback both require a fresh owner approval.
- Deployment dispatch and rollback are always approval-gated, are pinned to a full 40-character commit SHA plus an explicit environment input, and rollback re-dispatches the last previously successful commit for the same repository and environment.
- Owner notifications are claimed with row locks per channel surface, so the same alert is delivered exactly once, while the local surface is pull-based and is only marked delivered after an authenticated owner acknowledgement.
- The web dashboard is served from the control plane with a per-request CSP nonce, has no build step and no third-party runtime, never holds a credential beyond session storage, and can only mutate state through the documented approval-gated endpoints.

## Remaining implementation priorities

1. Keep hosted CI green and configure enforced required checks on `main`; latest exact-main CI passes, but GitHub branch metadata reports `protected=false`. Reconcile the two non-main branches under the documented single-main policy without force-pushing or deleting work.
2. Provision a real PostgreSQL instance, run migrations, and exercise task recovery, approval resume, quota guards, memory retrieval, agent lifecycle and the authenticated dashboard against live data.
3. Activate NIM, Tavily and GitHub App credentials; verify each live call at zero spend.
4. Wire the isolated Docker runner into repository checkout, code-write, test execution and CI-driven engineering; run it on a configured Docker host and verify a real self-evolution proposal end to end.
5. Verify dynamic agent execution and measure output-quality beyond execution-reliability metrics.
6. Verify daily intelligence, 48-hour project generation, repository validation and deployment dispatch against live GitHub Actions runs.
7. Schedule encrypted backups on a durable host, complete an isolated restore drill, then verify alert delivery and incident automation.
8. Activate and verify Telegram, WhatsApp and local channel delivery, including approval notification routing.
9. Build and deploy the documented TLS ingress, then confirm the dashboard over the real public endpoint.


## Portfolio checkpoint — 9 November 2026, 04:12 IST

- Main is `c345f442c6c1a0885ab9acd415c637928c3cf3b9`; exact-main CI [#42529608291](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42529608291) completed successfully on that commit.
- GitHub currently reports only `main` and `fix/sandbox-require-rootless-docker-20261109`. The latter is `39f15a97ad82936030734526d6771feca55c6e89`, **5 commits ahead and 13 behind** main; the refs have diverged. It changes the sandbox runner, tests, threat model, and readiness ledger.
- The repository's documented single-branch policy is therefore still violated. No branch was deleted or merged in this run. Main remains unprotected.
- The production sandbox gap remains: main still invokes Docker as `--user=0:0`; the candidate branch's rootless preflight has not been verified against a live rootless Docker daemon or wired into the GitHub engineering loop.
- A green CI run verifies the main commit's automated checks only. PostgreSQL, NVIDIA NIM, GitHub App, worker host, and messaging integrations remain unverified without their authorized runtime environment and credentials.

## Portfolio update — 9 November 2026, 09:17 IST

- Current main is `3f84843a3d43de77a70f1bfcb812ce84897fd2f4`; hosted CI [#42557833040](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42557833040) passed.
- The rootless candidate is 5 ahead / 13 behind main. Main still uses `--user=0:0`; the rootless daemon and digest-pinned integration fixture are not available, so no runtime identity claim is made.
- The installer restore path uses `psql -v ON_ERROR_STOP=0`, which can allow SQL errors to continue and can misreport a partial restore. This is tracked in [issue #6](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/issues/6); it has not been changed or executed.
- Main remains unprotected. Branch-policy changes and sensitive runtime writes require owner/admin action.

## Current engineering checkpoint — 9 November 2026, 17:12 IST

This checkpoint supersedes earlier status entries that referenced main commit `3f84843a` and described the rootless preflight as branch-only.

- Last fully code-verified main: `c8fd8b72046d5db0e2dcd937c502a8e4dec498a9`; the status-ledger updates are documentation-only commits on `main`.
- Exact-main GitHub Actions run [#42612939828](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42612939828) passed: frozen install, shell validation, build, typecheck, unit tests, and the Cloudflare edge suite. The edge suite reports 7/7 passing tests.
- Rootless Docker preflight is on main and is covered by `packages/sandbox/src/docker-runner.ts` and `tests/sandbox.test.js`. This verifies daemon metadata handling, not a live Linux Docker host or effective host UID/GID mapping.
- GitHub lists three branches: `main`, `feat/nvidia-nim-orchestration`, and `fix/sandbox-require-rootless-docker-20261109`. All report `protected=false`; the two non-main branches remain a single-main-policy violation. No branch was deleted or force-pushed.
- Read-only Cloudflare D1 inspection: staging has only `_cf_KV`; production has existing application tables but `tasks` lacks the four pipeline-link columns. Both queries reported zero rows written and `changed_db=false`.
- Added `infra/cloudflare/tests/staging-config.test.mjs` to assert staging D1/queue isolation, absence of production resource IDs/names and AI binding, absence of committed secrets, and presence of migrations 0001–0007. Updated `infra/cloudflare/STAGING.md` and the staging config's billing-attestation comment.
- Issue [#9](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/issues/9) now records the staging schema evidence, exact CI result, and remaining prerequisites.
- No remote D1 migration, staging Worker deployment, webhook change, production deployment, credential read, or billing change was performed.

Remaining blockers: dedicated staging Telegram bot secrets; a verified staging control-plane HTTPS endpoint and separate API/approval tokens; Wrangler migration and staging Worker smoke tests; a real rootless Linux Docker host; and owner/admin branch protection plus cleanup of non-main branches.

## Production continuation — 10 November 2026, 06:30 UTC

- Main contains additive migration `0012_telegram_business_message_outbox.sql` and Cloudflare Worker support for Telegram Business `business_message` updates. The outbox persists `business_connection_id` and sends replies through that same connection. The migration sequence test, D1-native acceptance tests and legacy Worker fixtures were updated.
- The production `/status` response now distinguishes stale Telegram ingress from recent updates, NVIDIA planning configuration from verified live inference, and agent execution configuration from its lock. The code is covered by regression tests.
- Exact-main hosted CI [#42768612524](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42768612524) passed build, unit/regression tests, Cloudflare migration/inference tests, dependency audit, secret scan and operational script checks on `e3be4dbdfd3a5c8be6d292506c72278e3c2f4d05`.
- The production deploy workflow now uploads a Worker version as a permission preflight before applying D1 migrations, then promotes the exact returned version ID. This avoids mutating production D1 when Worker upload permission is absent. It has not yet passed CI or been used for a production deployment.
- The latest observed production deployment attempt [#42768451608](https://github.com/KUNDURUHIMANEESHREDDY/cloudpilot/actions/runs/42768451608) stopped in the verify job because the then-current release checks failed; the deploy job was skipped. It did not deploy the newer Business update code or migration 0012.
- Read-only production D1 inspection at 06:25 UTC found 34 inbound Telegram events, latest at 2026-11-09T15:43:20.082Z, one legacy task, no D1-native task approvals or execution plans, and no NVIDIA quota rows. Production D1 had migrations through 0011; migration 0012 was not applied. This is not evidence of live NVIDIA inference.
- A subsequent Telegram `/status` exchange at 06:29 UTC produced a reply reporting 27 stored updates and a recent timestamp, but the production D1 ledger did not advance in the same observation window. The active Telegram update route and the inspected D1/Worker may therefore not be the same runtime path; do not certify Telegram-to-production-D1 ingress until correlated by matching update ID and outbox record.
- Production Worker settings read-only confirmed NVIDIA planning flags and a verification timestamp, but both `NVIDIA_NIM_EXECUTION_ENABLED` and `CLOUDPILOT_AGENT_EXECUTION_ENABLED` remain false. No live inference, task dispatch, or bounded execution is accepted.
- Cloudflare API specification confirms the Worker Versions upload endpoint requires **Workers Scripts Write** (or an accepted broader Workers Admin/Editor permission). The token's Wrangler identity check passed, but upload failed with `No access to the specified resource`; the exact permission assignment for `CLOUDFLARE_WORKERS_DEPLOY_TOKEN` remains to be corrected and then verified by the new upload preflight.

Production remains locked. Do not run the new production release until its CI, Worker upload preflight, environment protection and owner deployment authorization all pass.
