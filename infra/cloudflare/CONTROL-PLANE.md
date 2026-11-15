# CloudPilot Cloudflare D1 control plane

## Purpose

The Cloudflare-native control plane is served by the existing cloudpilot-edge Worker.

- Dashboard: https://cloudpilot-edge.himaneeshreddyk.workers.dev/dashboard
- Health: https://cloudpilot-edge.himaneeshreddyk.workers.dev/health
- Readiness: https://cloudpilot-edge.himaneeshreddyk.workers.dev/ready

It uses the existing production D1 database and cloudpilot-events queue. It creates no database, provisions no local service, and does not migrate legacy PostgreSQL records.

## Sign-in and security

The Cloudflare D1 dashboard does not require CONTROL_PLANE_API_TOKEN, CONTROL_PLANE_APPROVAL_TOKEN, or a manually pasted browser credential.

1. Open the dashboard and select Sign in with Telegram.
2. The dashboard displays a one-time /dashboard_login CODE command.
3. Send the exact command to the existing CloudPilot bot from your configured owner's private Telegram chat.
4. The dashboard receives a short-lived browser session automatically.

The Worker verifies the Telegram sender against TELEGRAM_OWNER_ID. Login codes expire after five minutes and are single-use. The Worker stores only a SHA-256 hash of the code and session token in D1. Browser sessions expire after 12 hours and use a Secure, HttpOnly, SameSite=Strict cookie. Logout revokes the D1 session. State-changing API requests require a same-origin Origin header.

Task approvals and exact step approvals remain explicit application-level decisions in D1. Removing the separate browser approval token does not remove those owner approval records, action-hash checks, provider eligibility checks, or execution gates.

This login flow uses the existing Telegram bot, webhook, D1 binding, and owner ID. Cloudflare Access is not required.

## Data scope

The dashboard reads and, where supported, updates records already present in D1:

- Task ledger, task runs, task/run/orchestrator events, and job status.
- Pending task approvals and exact action-hash-bound step approvals.
- Owner memory in agent_memory, with writes routed through the memory sync outbox and existing queue.
- Existing Worker readiness and provider catalog.

Legacy PostgreSQL-only organization, intelligence, proposal, incident, deployment, scheduler, and agent-registry records are not displayed as though they had been migrated.

## Provider keys

Provider-key management is separate from dashboard sign-in.

The optional Worker secret CLOUDFLARE_WORKER_SECRETS_API_TOKEN is needed only when the dashboard must write provider API keys into Cloudflare Worker Secrets. It must be scoped to the CloudPilot account and Worker. Without it, the dashboard still works for D1 tasks, approvals, memory, readiness, and provider status; provider-key writes report that secret management is not configured.

The token is used server-side only. Secret values are not stored in D1, returned by the API, or logged. Saving a provider key does not select the provider, change model routing, alter runtime switches, or start inference. Cloudflare-hosted models are not used.

## Runtime invariants

The dashboard reports current planning/execution settings from /ready and does not expose mutation controls for them. This implementation does not change:

- CLOUDPILOT_AGENT_EXECUTION_ENABLED
- CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED
- CLOUDPILOT_MODEL_PLANNING_ENABLED
- CLOUDPILOT_MODEL_EXECUTION_ENABLED
- CLOUDPILOT_MODEL_CHAT_ENABLED
- NVIDIA_NIM_EXECUTION_ENABLED
- CLOUDPILOT_MODEL_PROVIDER
- CLOUDPILOT_MODEL_ID
- nvidia_runtime_control

## Verification

Run:

    node --experimental-sqlite --test infra/cloudflare/tests/control-plane.test.mjs
    pnpm typecheck
    pnpm test:cloudflare-nim
    pnpm test
    node scripts/security-gate.mjs
    git diff --check

Tests use isolated in-memory SQLite databases loaded from committed D1 migrations. They do not connect to or mutate production D1.

## Legacy Node services

apps/control-plane, apps/worker, and apps/scheduler remain transitional PostgreSQL-backed services with their own legacy authentication configuration. This change removes the two manual bearer-token prompts only from the Cloudflare D1 dashboard.
