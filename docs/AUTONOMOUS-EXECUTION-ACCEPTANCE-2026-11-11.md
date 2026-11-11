# CloudPilot autonomous-execution acceptance — 11 November 2026

## Decision

**Not accepted for production readiness.** Local implementation checks pass, but live staging acceptance is blocked. No production resources were changed during this review.

## Requirement status

| Requirement | Status | Evidence / remaining gate |
|---|---|---|
| Agents execute approved tools | Not live-verified | The dispatcher, GitHub App adapter and exact-action approval path are implemented and covered by tests. Staging execution and NVIDIA inference are intentionally disabled; the live staging Worker has not run an approved tool. |
| Task state survives Worker restarts | Partial | D1 task, run, event and orchestrator ledgers are durable; restart/lease recovery is covered by local tests. A live staging Worker restart drill is still required. |
| Approval boundaries cannot be bypassed | Partial | Local tests cover owner-only task/step approvals, immutable action hashes, expiry, rejection and separate side-effect approval. Staging is still on migration 0010 and does not have the step-approval/evidence migrations 0011–0015. |
| Retries do not duplicate side effects | Partial | Local tests cover duplicate scheduler finalization, ambiguous side-effect outcomes and lease expiry without replay. No live external side-effect ambiguity drill has passed in staging. |
| Results are independently verified | Partial | Completion requires non-empty result text and persisted accepted evaluator evidence; local tests reject missing evidence. No live agent step has yet produced and persisted accepted evidence in staging. |
| Backups can be restored | Not verified | Backup/encryption and restore tooling exists and local tamper/round-trip tests pass. No live encrypted backup plus isolated D1 restore rehearsal has been completed. |
| Agent failures are observable | Partial | D1 orchestration events and sanitized failure fields exist. Production Worker Logs and Traces are enabled. Staging observability was absent at inspection; this branch adds persisted Logs and Traces configuration to both Wrangler configs, pending deployment. A live injected-failure/alert-delivery test remains outstanding. |
| End-to-end staging acceptance passes | Blocked | Current staging Worker is version 25 and staging D1 has migrations 0001–0010 only. The last recorded bootstrap run failed Telegram `getMe` with HTTP 401 before migrations/deployment. Current source requires migrations 0011–0015 and a matching Worker deployment. |

## Verification performed

### Local, on the exact GitHub main head

- Repository synchronized to `8e8e9297490e221429fa6f0906d0fd03e2d3ffce`.
- `pnpm test`: 126 passed, 0 failed.
- `pnpm test:cloudflare-nim`: 94 passed, 0 failed before the observability change; 95 passed, 0 failed after it.
- `pnpm audit --audit-level high`: no known vulnerabilities.
- `node scripts/security-gate.mjs`: passed; 192 tracked files inspected.
- Wrangler 4.159.0 dry-run packaging passed for both staging and production configs.
- `git diff --check`: passed.

The test suites include approval/hash enforcement, expired approvals, rejected-step terminality, duplicate scheduler finalization, expired leases, ambiguous side-effect non-replay, evaluator-evidence gating, controlled exact-action execution, GitHub App token scope and staging dispatch policy. These are local tests, not live execution evidence.

### Live Cloudflare inspection

**Staging**
- Worker: `cloudpilot-edge-staging`, current deployed version 25.
- D1: `cloudpilot-staging`; migration history ends at `0010_orchestrator_step_runs.sql`.
- Missing live schema includes step approvals, memory lifecycle, NVIDIA runtime control and step evaluator evidence.
- Staging execution/planning flags are false, as intended.
- `/health`: HTTP 200.
- `/ready`: HTTP 200, `ready=true`, `planner=d1-native`, `inference=disabled`. This response comes from the older deployed Worker and does not prove readiness of the current source.
- D1 currently contains 5 tasks, 5 task approvals, 5 plans, 5 orchestrator jobs and 9 orchestrator events; no step runs or failure rows were present.
- The deployed staging Worker has Telegram and NVIDIA secret bindings, but no GitHub App secret bindings. Secret values were not read.

**Production — read-only inspection only**
- Worker: `cloudpilot-edge`, version 61 at 100% traffic.
- D1 includes the step-approval, memory lifecycle, NVIDIA runtime-control and step-evidence schema.
- `CLOUDPILOT_AGENT_EXECUTION_ENABLED=true`, `NVIDIA_NIM_EXECUTION_ENABLED=true`, and the D1 NVIDIA runtime-control row is enabled.
- D1 currently has one task and zero task approvals, execution plans, orchestrator jobs or step runs. No live agent execution is established by these configuration facts.
- Production Logs and Traces are enabled and persisted at 100% sampling.
- Production was not used for test execution, migration, backup, restore or deployment.

## Required blockers to clear

1. Replace the dedicated staging Telegram bot token. The last staging bootstrap preflight received HTTP 401 from Telegram. Use only the dedicated staging bot (configured ID `9244087401`); never reuse the production bot token.
2. Configure the GitHub Actions `cloudpilot-staging` environment with `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY`. The App must be installed on this repository with Contents:write and Actions:write. Do not introduce a PAT.
3. Rerun the owner-dispatched staging bootstrap from `main`. It must apply migrations 0011–0015 to staging D1 only, deploy the matching staging Worker, install staging-only secrets, verify health/readiness, register the dedicated staging webhook and complete live acceptance.
4. Independently verify the NVIDIA Step 5 Preview zero-cost entitlement and quota/billing terms before any staging inference test. Keep staging inference and agent execution disabled until this is established; no paid fallback is permitted.
5. Run a live approved-tool execution and capture the actual tool receipt, returned result, evaluator decision, persisted evidence and D1 settlement. Then exercise restart, expired lease, duplicate scheduler and ambiguous side-effect recovery against staging.
6. Run an encrypted backup and restore into the separately provisioned empty restore-rehearsal D1 using the dedicated restore-only credential and independently protected passphrase. Compare schema and row-count manifest; do not restore into production or the working staging database.
7. Verify persisted staging Logs/Traces and inject a controlled agent failure. Confirm the failure event, sanitized error, lease/task state and owner alert are observable.

## Change in this branch

Both `infra/cloudflare/wrangler.staging.toml` and `infra/cloudflare/wrangler.toml` now declare persisted Worker Logs and Traces, with a regression test preventing future config drift. This preserves the already-live production observability configuration and makes staging observability part of the reviewed deployment config. It has not yet been deployed.
