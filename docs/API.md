# Control plane API

## Network posture

The control plane binds to loopback (127.0.0.1) by default. It requires a random CONTROL_PLANE_API_TOKEN of at least 32 characters for every /v1/* route. Approval decisions additionally require a separate CONTROL_PLANE_APPROVAL_TOKEN in the X-CloudPilot-Approval-Token header. Do not expose the service directly to the public internet. Public access must terminate TLS at a trusted reverse proxy and enforce rate limits, request limits and network policy.

## Bootstrap

1. Apply schema: npm run db:migrate.
2. Set CLOUDPILOT_OWNER_SUBJECT to a stable, verified owner identity and run npm run db:bootstrap-owner.
3. Copy the emitted owner UUID into CLOUDPILOT_OWNER_ID.
4. Generate two independent random secrets for the API and approval tokens; inject them through the deployment secret store.
5. Start the API with npm run dev:api for local development or npm run build followed by npm run start:api for compiled runtime.

## Endpoints

All /v1/* endpoints require Authorization: Bearer <CONTROL_PLANE_API_TOKEN>.

| Method | Path | Purpose |
|---|---|---|
| GET | /health/live | Process liveness only |
| GET | /health/ready | PostgreSQL schema readiness |
| POST | /v1/tasks | Enqueue an owner-scoped task with an idempotency key and required department |
| GET | /v1/tasks | List owner tasks; optional limit 1–100 |
| GET | /v1/approvals | List pending owner approval requests |
| GET | /v1/tasks/:id | Read an owner-scoped task |
| GET | /v1/tasks/:id/events | Read task event history |
| POST | /v1/memory | Store provenance-tagged memory (credential-like content rejected) |
| POST | /v1/memory/search | Owner/project-scoped full-text memory search |
| DELETE | /v1/memory/:id | Delete an owner-scoped memory item |
| POST | /v1/approvals | Create an approval request bound to an action hash |
| POST | /v1/approvals/:id/decision | Approve/reject with the separate step-up credential |

Approval requests expire and decisions are one-time. The separate approval token is a bootstrap-level step-up control; it is not a substitute for a stronger interactive identity provider or hardware-backed MFA in a public deployment.

## Example task

POST /v1/tasks
Authorization: Bearer <token>
Content-Type: application/json

{
  "title": "Inspect service health",
  "objective": "Review current service health and report verified issues.",
  "department": "operations",
  "risk": "low",
  "idempotencyKey": "health-review-2026-11-08-001"
}

## Current limitations

The API can persist tasks and memory, create approval records, and report status. It does not yet have a fully wired authenticated user/session system, Telegram/WhatsApp command adapter, or a production-ready public ingress. Task execution requires the worker runtime and a real task executor, which are still under implementation.
