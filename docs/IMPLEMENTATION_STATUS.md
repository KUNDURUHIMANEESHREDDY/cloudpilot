# Implementation status ledger

This ledger distinguishes committed code from verified runtime behavior. A file existing in GitHub does not mean its service is deployed or operational.

> Runtime boundary: an earlier AppDeploy control-center deployment exists separately from this GitHub repository. Its cron jobs and Telegram secrets are not connected to this repository's worker, provider runtime or control plane; do not treat that deployment as end-to-end verification of this codebase.

| Capability | Code present | Runtime verified | Status |
|---|---:|---:|---|
| Private CloudPilot repository and single main branch | Yes | Repository metadata checked; only main exists | Confirmed |
| Architecture, threat model, data model and 11-stage roadmap | Yes | Design review pending | Drafted |
| TypeScript monorepo, compiled ESM services and migration runner | Yes | Full local build passed on Windows with Node 26.11.1 and pnpm 10.0.0; 43/43 unit tests passed. GitHub Actions run #42502879989 did not start any job steps because GitHub reported failed recent account payments or a spending-limit restriction | Build and unit tests verified locally; hosted CI blocked externally |
| Reproducible dependency lockfile | Yes: `pnpm-lock.yaml` committed | Generated with pnpm 10.0.0; `pnpm install --frozen-lockfile --ignore-scripts` passed locally | Verified and committed |
| Dedicated Linux worker provisioning | Yes: hardened systemd units, root-only environment file bootstrap, NIM model discovery, database migration/owner bootstrap and health-check installer; installer/runbook aligned to pnpm 10.0.0 | Connected remote device is Windows 11. WSL Ubuntu 26.04 is present but has no Linux Node/pnpm/PostgreSQL client; Docker Desktop daemon is stopped. No production database/NIM credentials or separate always-on Linux host are configured | Prepared; production installation blocked |
| PostgreSQL versioned migrations, bootstrap, durable tasks/events, leases and retries | Yes | No DATABASE_URL supplied; migrations not run | Implemented, unverified |
| Department-scoped task routing and persistent agent plans/step results | Yes | No live worker run | Implemented, unverified |
| Multi-agent DAG planner/coordinator and specialist role catalogue | Yes | Full local suite passed, including planner capability-grant validation, DAG ordering, resume behavior and lifecycle event tests; no live worker run | Code and unit tests verified locally; runtime unverified |
| Owner approvals, exact action binding, single-use consumption and worker resume | Yes | No live database/API run | Implemented, unverified |
| Capability-scoped tool gateway and audit records | Yes | No live tool calls | Implemented, unverified |
| Persistent owner memory and full-text search | Yes | No live database; vector search and knowledge graph not implemented | Partial, unverified |
| NVIDIA NIM adapter, model discovery and monthly INR 0 quota guard | Yes | No NIM credentials or verified account entitlement | Code implemented, not activated |
| Provider failover | Router includes sequential no-cost fallback, per-provider circuit breaker, cooldown, half-open recovery and persisted provider-health observations; optional generic OpenAI-compatible secondary adapter is available | Seven router tests, four secondary-adapter tests and strict isolated type-check passed locally; only NIM is configured by default, secondary provider credentials/free-tier attestation are absent; full worker runtime not tested | Partial; adapter and resilience logic implemented, cross-provider runtime pending |
| GitHub App authentication and private repository allowlist | Yes | No App credentials or installation permissions | Code implemented, not activated |
| GitHub issues, file read/write, branches, PRs, reviews and guarded merges | Yes | No live GitHub App operation | Code implemented, not activated |
| Private project repository creation | Yes; deterministic per task | Requires GitHub App user access token with Repository creation: write and App installation access to new repos | Code implemented, not activated |
| Isolated coding workspace and secure test runner | Yes: digest-pinned Docker runner, network disabled, read-only root filesystem, dropped capabilities, no-new-privileges, PID/memory/CPU/output/time limits, private ephemeral workspace and traversal checks | Four focused tests, strict isolated type-check and fake-Docker process/workspace test passed locally; no Docker daemon/image, and runner is not wired into GitHub engineering loop | Execution primitive implemented; integration and real Docker verification pending |
| GitHub Actions execution | Push + workflow_dispatch on main; pnpm 10.0.0, Node 22, frozen lockfile, shell syntax and full test steps | Run #42502879989 failed before any step because GitHub reported recent account payment failure or spending-limit restriction; no hosted runner was allocated. No spend limit was increased | Workflow corrected for deterministic installs; hosted execution blocked externally |
| Tavily web search, evidence registry, citation validation and 90-point opportunity scoring | Yes | Requires free-plan API key and confirmed PAYG-disabled setting | Code implemented, not activated |
| Daily intelligence and 48-hour durable scheduler | Yes | Scheduler not deployed; intelligence requires Tavily; innovation requires GitHub repo creation token | Implemented, unverified |
| Project specification quality gate (90+, private, INR 0) | Yes | Full local suite passed, including the private-repository and zero-monthly-cost gate tests; no live project-generation run | Code and unit tests verified locally; runtime unverified |
| Innovation agent and private project scaffold pipeline | Yes | Requires NIM, Tavily, GitHub App and repository-creation credentials; generated code is not yet executed in a sandbox | Partial, not activated |
| Agent performance evaluation | Yes: per-step start/completion/failure/approval-wait events; 30-day success-rate, successful latency, open-attempt and confidence metrics | No live worker run; no agent output-quality benchmark or automated remediation | Partial; telemetry and scoring implemented |
| Dynamic agent creation and lifecycle management | No | — | Not implemented |
| Self-evolution, sandboxed changes and rollback | No | — | Not implemented |
| Monitoring, backups, incident automation and provider failover | Operations executor reports task/approval/memory state, persisted provider health and live circuit status; encrypted PostgreSQL backup and guarded restore scripts are committed | Backup/restore shell flow checked with fake CLI tools only; no live database restore drill, scheduled backup, alert delivery or incident automation | Partial; monitoring and backup tooling foundation only |
| Telegram control channel | Yes: private-chat allowlist, long polling, persisted offsets, status/tasks/approvals commands and approval notifications | Two shared approval-header regression tests passed locally; no bot token configured for this repository's worker or live control-plane run; separate AppDeploy credentials are not connected to this runtime | Implemented, unverified |
| WhatsApp Business Cloud API | Yes: signed webhook verification, sender allowlist, durable inbox, idempotent message intake, retry handling, task/approval commands | Two shared approval-header regression tests passed locally; no live webhook or Business Cloud API run | Implemented, unverified |
| Local and authenticated secure public ingress | Loopback-bound control plane and WhatsApp webhook defaults; Nginx TLS reverse-proxy template with API/webhook rate limits and health-path restrictions | Nginx template syntax tested locally with temporary certificate; real domain, certificate, firewall and public host not configured | Ingress template validated; live runtime pending |
| Web dashboard | Intentionally deferred | — | Stage 11 |

## Verification performed in the current build session

- Cloned the private repository using a single-branch clone; the checkout contains only `main`.
- Generated and committed `pnpm-lock.yaml` with the repository-pinned pnpm 10.0.0.
- `pnpm install --frozen-lockfile --ignore-scripts` passed locally.
- Full `pnpm test` passed locally: TypeScript project build succeeded and all 43/43 unit tests passed.
- `node --check infra/scripts/worker-bootstrap.mjs` passed.
- GitHub Actions run #42502879989 did not allocate a runner or execute a step. Its check annotation explicitly reports recent account payment failure or a spending-limit restriction. The workflow is not marked green, and no billing limit was raised.
- Not verified: clean Linux shell-script execution on a supported worker, real PostgreSQL migrations, a live Docker daemon/image execution, NVIDIA NIM or secondary-provider calls, GitHub App operations, Telegram/WhatsApp delivery, scheduled backups, or production deployment. The Linux installer remains unrun.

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

Never put secret values in this ledger or Git history.

## Current operational safeguards

- No paid-provider fallback.
- NIM inference is blocked unless the no-cost entitlement and monthly caps are configured.
- Tavily uses Basic Search only, with an internal cap of 800 credits/month against its documented 1,000-credit free allowance. The worker requires an operator attestation that PAYG is disabled.
- New project repositories are private by default and deterministically named per task.
- The CloudPilot repository itself is main-only. The GitHub adapter rejects branch creation, PR creation and PR merging against CloudPilot.
- Sensitive CloudPilot main-branch writes, PR merges, deployments, destructive operations and permission changes are approval-gated.
- Project generation is not marked tested: the current innovation executor creates a documented private scaffold and CI workflow, but does not execute generated code in an isolated sandbox.

## Remaining implementation priorities

1. Restore GitHub Actions execution without increasing the ₹0 spending limit; the full build and 43 unit tests now pass locally, but hosted CI has not run because of the account-level billing restriction.
2. Run database migrations and integration tests for task recovery, approval resume, quota guards and memory.
3. Activate NIM, Tavily and GitHub App credentials; verify each live call at zero spend.
4. Integrate the new isolated Docker runner with repository checkout, code-write, test execution and CI-driven engineering; run it on a configured Docker host.
5. Add vector memory, knowledge graph, dynamic agent lifecycle and output-quality evaluation beyond execution reliability metrics.
6. Complete daily intelligence, 48-hour project generation, repository validation and deployment gates.
7. Schedule encrypted backups on a durable host, complete an isolated restore drill, then implement alert delivery, incident automation and self-evolution with rollback.
8. Implement Telegram, WhatsApp, secure local/public ingress.
9. Build the complete web dashboard last.
