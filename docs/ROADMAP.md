# CloudPilot delivery roadmap

These stages are the implementation order for the **complete product**. They are not optional feature tiers. All work is committed directly to the single `main` branch; no other branches are to be created.

| Stage | Scope | Exit evidence |
|---|---|---|
| 1 | Complete architecture and infrastructure design | ADRs, threat model, service boundaries, data model, deployment and recovery design |
| 2 | GitHub repository and project scaffolding | Reproducible install/build/test, CI, security baseline, private repo and main-only workflow |
| 3 | Core orchestrator and persistent memory | Durable task state, scheduler, event log, memory retrieval, crash recovery and idempotency tests |
| 4 | NVIDIA NIM integration and provider failover | Real authenticated adapter, health/capability checks, zero-cost policy enforcement, timeout/retry/circuit-breaker tests |
| 5 | Multi-agent execution framework | Specialist registry, delegation, concurrency limits, tool permissions, evaluation, cancellation and audit |
| 6 | Autonomous GitHub engineering engine | Issues, repository analysis, coding workspace, tests, reviews, PRs, guarded merges and deployment workflows |
| 7 | Research and product intelligence | Source-backed trends, competitor evidence, opportunity scoring, provenance and daily recommendations |
| 8 | 48-hour project generation | Scheduled discovery/build pipeline, reproducible scoring, 90/100 threshold, private repo handling and approval gates |
| 9 | Self-evolution | Health audits, improvement proposals, sandboxed changes, regression validation, approval, rollout and rollback |
| 10 | Operations and non-dashboard control channels | Monitoring, recovery, security, backups, Telegram, WhatsApp, local and authenticated encrypted public access |
| 11 | Web dashboard | Complete dashboard/control center, built only after backend and messaging channels are independently operational |

## Global acceptance gates
Every stage includes implementation, tests, observability, security review, operational documentation, and a recorded pass/fail result. No placeholder adapters or simulated successful operations count as completion. A failed gate blocks production activation, not the overall product scope.

## Current status

The implementation is in progress. The following states are evidence-based; see [docs/IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) for file-level detail and verification limits.

| Stage | Current state | Main remaining acceptance gate |
|---|---|---|
| 1. Architecture | Design documents and threat model exist | Formal architecture review and approval |
| 2. Repository scaffolding | TypeScript monorepo, migrations and manual CI workflow exist | Reproducible lockfile, full build/test run and CI result |
| 3. Orchestrator and memory | Durable tasks, worker leases, event log and full-text memory exist | Live PostgreSQL recovery tests, idempotency verification, vector/graph retrieval |
| 4. Provider integration | NIM adapter, optional verified-compatible adapter, quotas, circuit breakers and health telemetry exist | Live zero-cost NIM configuration and a separately verified secondary provider |
| 5. Multi-agent framework | DAG planning, specialist executors, approval gates and execution-reliability scoring exist | Dynamic agent creation/lifecycle, output-quality evaluation and live worker verification |
| 6. GitHub engineering | GitHub App tools and repository operations exist; isolated Docker runner exists as a separate primitive | Wire sandbox into repository engineering, validate real test execution, activate GitHub App and deployment gates |
| 7. Research intelligence | Research/evidence/scoring code exists | Live source credentials, provenance validation and daily recommendations |
| 8. 48-hour project generation | Scheduler and 90-point quality-gate code exist | Live schedule, validated project build, private repository creation and deployment |
| 9. Self-evolution | Not implemented as an autonomous proposal/validation/rollout system | Build guarded self-improvement, regression validation, approval, rollout and rollback |
| 10. Operations and channels | Channel code, Nginx ingress template, provider telemetry and encrypted backup scripts exist | Live Telegram/WhatsApp, deployed TLS ingress, scheduled backups, restore drill, alerts and recovery |
| 11. Web dashboard | Intentionally deferred | Begin only after stages 1–10 pass their acceptance gates |

- [x] Target repository confirmed: `KUNDURUHIMANEESHREDDY/cloudpilot` (private).
- [x] Single-branch policy recorded: `main` only.
- [ ] No stage is yet certified complete end to end.

A checked item means evidence exists in the repository; it must not be inferred from a plan alone.
