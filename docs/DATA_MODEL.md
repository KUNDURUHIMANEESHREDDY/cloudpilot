# Durable data model blueprint

PostgreSQL is the canonical store. All mutable business entities use UUID primary keys, UTC timestamps, explicit status enums/check constraints, and tenant/owner scoping. Migrations are append-only and reversible where safe.

## Core tables
- `owners`: owner identity, status, created_at.
- `identities`: channel/provider subject mapping, verification state, owner_id; unique per provider subject.
- `agents`: agent key, department, lifecycle status, definition version, concurrency cap.
- `agent_capabilities`: agent_id, capability, resource scope, expiry.
- `tasks`: owner_id, objective, status, risk, priority, idempotency_key, deadline, created_at; unique owner/idempotency key.
- `task_dependencies`: task_id, depends_on_task_id; cycle prevention in orchestration layer.
- `task_runs`: task_id, attempt, worker_id, lease_until, started_at, finished_at, outcome.
- `task_events`: task_id, monotonic bigserial `id`, event_type, JSONB `payload`, actor_id, created_at; indexed by task/id.
- `approvals`: action_hash, requested_by, status, expires_at, decided_by, decided_at, decision_reason; one-time consumption.
- `tool_invocations`: actor, capability, resource, input_hash, policy_decision, outcome, correlation_id.
- `provider_accounts`: provider, model, enabled, verified_at, quota metadata; secret references only.
- `provider_health`: provider/model, status, latency, observed_at, failure_reason.
- `spend_ledger`: provider, task_id, estimated_inr, actual_inr, month_key; hard constraint/policy rejects any positive spend authorization.
- `memory_items`: owner_id, project_id, content_ref, content_hash, source, sensitivity, retention_until.
- `memory_embeddings`: memory_item_id, embedding vector, model/version, created_at (pgvector when available).
- `research_sources` and `evidence_items`: canonical URL, fetched_at, publisher, content hash, excerpt reference, claim linkage.
- `opportunities`: evidence set, score breakdown, confidence, decision, discovered_at.
- `projects`: opportunity_id, repository, specification, lifecycle status, 48-hour cycle id.
- `incidents`, `deployments`, and `audit_events`: operational history and immutable decision trail.

## Execution telemetry

Agent execution attempts append `task.step_started`, `task.step_completed`, `task.step_failed`, or `task.step_waiting_approval` events. Each event carries the same `stepId` and a unique `executionId` for that attempt. This distinguishes retries and approval waits without treating an approval pause as an agent failure. Failure events persist a sanitized error type, never the raw exception message.

The operations evaluator pairs events by task, actor, step and execution ID over a rolling 30-day window. It reports finalized-step success rate, successful-step latency, approval waits, attempts without a terminal event, and sample confidence. These are execution-reliability metrics, not semantic output-quality scores.

Provider health observations persist provider/model, healthy/degraded/unavailable status, latency and a fixed failure code. Raw provider error text and credentials are not stored.

## Invariants
- Owner/project scope is enforced in every query (prefer row-level security where supported).
- No secret values are persisted in these tables.
- Task events are append-only; current status is derived/maintained transactionally.
- Approval tokens bind to an exact action hash, expire, are single-use, and cannot authorize a modified action.
- Evidence stores provenance and fetch time; unsupported claims cannot be scored as verified facts.
- Embeddings are disposable indexes; canonical memory content and metadata remain recoverable without them.
