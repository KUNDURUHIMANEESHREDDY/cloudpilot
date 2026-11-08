# CloudPilot system architecture

## 1. Design goals
CloudPilot is a continuously operating autonomous engineering organization. It must be independently operable without a browser dashboard. It is designed around durable workflows, explicit policy enforcement, least privilege, evidence provenance, and human approval for sensitive actions.

## 2. Logical topology

```text
Telegram / WhatsApp / Local API / Secure Public API
                    |
           Authenticated Edge
                    |
          Control Plane / API
                    |
        Policy + Approval Engine
                    |
        Durable Orchestrator
          /      |       \\
   Scheduler  Event Bus  Agent Manager
                  |           |
            PostgreSQL   Specialist Agents
           + pgvector    (scoped toolsets)
                  |           |
       Memory / Audit      Tool Gateway
                              |
       +----------------------+----------------------+
       |          |           |          |           |
    NVIDIA NIM  GitHub    Research   Runtime/CI   Messaging
    Provider    Adapter   Adapters   Adapters     Adapters
       |
   Health + Cost Guard + Circuit Breaker

       Web Dashboard (Stage 11; not a dependency)
```

This is a logical architecture, not a claim that these services are already deployed.

## 3. Bounded contexts
- **Control plane:** API, authentication, sessions, command intake, status queries.
- **Policy and approvals:** authorization, spend ceiling, risk classification, approval tokens, deny-by-default rules.
- **Orchestration:** task DAGs, leases, retries, cancellation, deadlines, idempotency, durable event transitions.
- **Agent runtime:** specialist definitions, isolated context, tool grants, delegation limits, evaluation and lifecycle.
- **Provider gateway:** model/provider adapters, capability negotiation, health, rate limits, timeouts, circuit breakers and cost accounting.
- **Engineering:** GitHub App/OAuth, repository checkout, isolated workspaces, code generation, test execution, review, PR lifecycle and guarded deployment.
- **Intelligence:** source collection, provenance, deduplication, evidence extraction, trend and competitor analysis, scoring.
- **Innovation:** 48-hour cadence, candidate generation, 90/100 gate, project specification, repository bootstrap and build validation.
- **Evolution:** self-audit, change proposal, sandbox, regression suite, approval, rollout and rollback.
- **Operations:** telemetry, alerting, health, backup/restore, incident management and disaster recovery.
- **Channels:** Telegram Bot API, WhatsApp Business Cloud API, local access and secure public access.
- **Dashboard:** Stage 11 read/write client of stable APIs; it must not contain core business logic.

## 4. Data and persistence
PostgreSQL is the durable source of truth. Use migrations and explicit schema versioning. Core records include owners, identities, credential metadata (never secret values), agents, capabilities, tasks, dependencies, runs, leases, events, approvals, tool calls, provider health, budgets, memory items, source documents, evidence, opportunities, projects, repositories, deployments, incidents, and audit events.

Use pgvector for semantic retrieval where available. Keep canonical structured facts relational. Store large artifacts in private object storage or a controlled filesystem with content hashes and retention policy. Memory must be provenance-aware, scoped by owner/project, and support deletion and retention policies.

## 5. Execution model
1. Intake command or scheduled trigger.
2. Authenticate caller and normalize request.
3. Build an execution plan and classify risk/cost.
4. Authorize every requested capability; deny if any required policy is missing.
5. Persist task, plan, and event before dispatch.
6. Lease work to an eligible agent; enforce concurrency, deadlines, and cancellation.
7. Route every external action through the tool gateway.
8. Persist outputs, provenance, token/cost accounting, and audit events.
9. Evaluate outputs against task-specific acceptance criteria.
10. Request human approval for gated actions; otherwise continue within policy.
11. Reconcile side effects and mark terminal state only after verification.

Retries must be bounded and idempotent. A worker crash must not lose accepted work or duplicate non-idempotent side effects.

## 6. Provider and ₹0 policy
NVIDIA NIM is the preferred model integration from the agreed requirements. No provider key, endpoint, model ID, API compatibility, quota, or no-cost availability is assumed. The provider adapter must be configured and verified before use. The spend guard uses a hard INR 0 authorization ceiling: paid requests are rejected before network dispatch. Failover is limited to explicitly configured no-cost providers; if none is available, tasks pause and raise an alert rather than silently spending.

## 7. GitHub engineering model
Use a GitHub App with minimal repository permissions where possible. Private repositories are the default. Engineering tasks run in isolated ephemeral workspaces. A change must pass formatting, type checks, unit/integration/security tests and independent review before PR creation. Main-branch writes/merges are governed by required checks and approval policy. Production deployment is always approval-gated. CloudPilot itself follows the owner's one-branch requirement: all work is committed directly to `main`; no branch creation is permitted.

## 8. Channel security
Telegram and WhatsApp webhook requests must be authenticated/verified, replay-protected, rate-limited and mapped to an allowlisted owner identity. Local API binds to loopback by default. Public exposure requires TLS, strong authentication, CSRF/origin protections where applicable, rate limits, and explicit configuration. Messages are commands, not authorization by themselves; sensitive actions require a separate approval challenge.

## 9. Observability and resilience
Emit structured logs, metrics and traces with correlation IDs while redacting secrets and private content. Monitor worker liveness, queue age, task latency, provider availability, spend authorization, schedule drift, backup freshness, webhook failures and incident state. Backups must be encrypted and restore-tested. Use circuit breakers, bounded retries, dead-letter handling, health checks and runbooks.

## 10. Deployment topology
The initial target is a low-cost single-node deployment with PostgreSQL and separate worker processes, while keeping interfaces compatible with later horizontal scaling. No infrastructure is considered free until current quotas, persistence, egress, sleep policies and commercial terms are verified. The application must degrade safely when a free-tier resource is unavailable.

## 11. Dashboard-last rule
All business logic and control surfaces are API/channel-first. Telegram, WhatsApp, local API and secure public API must be operational before Stage 11 begins. The dashboard is a client, never the orchestrator or the sole way to operate the system.
