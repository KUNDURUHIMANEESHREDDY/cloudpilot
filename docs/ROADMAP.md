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
- [x] Target repository confirmed: `KUNDURUHIMANEESHREDDY/cloudpilot` (private).
- [x] Single-branch policy recorded: `main` only.
- [ ] Stage 1 architecture approved and complete.
- [ ] Stage 2 scaffolding and CI verified.
- [ ] Stages 3–11 implemented and acceptance-tested.

A checked item means evidence exists in the repository; it must not be inferred from a plan alone.
