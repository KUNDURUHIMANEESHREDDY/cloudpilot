# CloudPilot Cloudflare D1 control plane

## Purpose

The Cloudflare-native control plane is served by the existing cloudpilot-edge Worker. It is a thin dashboard and authenticated API over the existing production D1 database and cloudpilot-events queue.

- Dashboard: https://cloudpilot-edge.himaneeshreddyk.workers.dev/dashboard
- Health: https://cloudpilot-edge.himaneeshreddyk.workers.dev/health
- Readiness: https://cloudpilot-edge.himaneeshreddyk.workers.dev/ready

It uses the existing D1 binding DB, the existing database cloudpilot, and the existing EVENTS queue producer. It creates no database, provisions no local service, and applies no schema migration.

## Data scope

The dashboard reads and, where supported, updates records already present in D1:

- Task ledger, task runs, task/run/orchestrator events, and job status.
- Pending task approvals and exact action-hash-bound step approvals.
- Owner memory in agent_memory, with writes routed through memory_sync_outbox and the existing Mem0 synchronization queue.
- Existing Worker readiness and provider catalog.

Legacy PostgreSQL-only organization, intelligence, proposal, incident, deployment, scheduler, and agent-registry records are not displayed as if they had been migrated. The Node.js PostgreSQL services remain transitional legacy components; they are not a dependency of this Worker dashboard. Do not delete or migrate their data as part of this change.

## Security model

Three Worker secrets are needed:

1. CONTROL_PLANE_API_TOKEN — bearer credential for dashboard/API reads and ordinary writes.
2. CONTROL_PLANE_APPROVAL_TOKEN — distinct step-up credential required for approval decisions, memory deletion, and provider-secret writes.
3. CLOUDFLARE_WORKER_SECRETS_API_TOKEN — Cloudflare API token used server-side only by the provider-secret writer. It requires Workers Scripts Write access for the account.

CLOUDFLARE_ACCOUNT_ID and CLOUDPILOT_EDGE_URL are non-secret Worker variables in wrangler.toml. The secret-management code is constrained to the cloudpilot-edge script and a fixed provider-binding allowlist. Secret values are not stored in D1, returned by the API, or logged.

The dashboard page itself is public, but every /v1/* endpoint requires bearer authentication. Sensitive writes additionally require the separate approval header. Browser credentials are kept in sessionStorage for the current tab session; no API credential is embedded in the page or source code.

## Configure authentication secrets

Run from the repository root on a machine where Wrangler is authenticated to the Cloudflare account.

Generate one token for each control-plane credential. Keep the generated values in a password manager; do not commit them or paste them into chat.

    $apiToken = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    $approvalToken = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    $apiToken
    $approvalToken

Store the values as Worker secrets. Wrangler prompts for each value:

    pnpm exec wrangler secret put CONTROL_PLANE_API_TOKEN --config infra/cloudflare/wrangler.toml
    pnpm exec wrangler secret put CONTROL_PLANE_APPROVAL_TOKEN --config infra/cloudflare/wrangler.toml

Use a Cloudflare API token restricted to the account and with Workers Scripts Write permission for the third secret:

    pnpm exec wrangler secret put CLOUDFLARE_WORKER_SECRETS_API_TOKEN --config infra/cloudflare/wrangler.toml

Do not use the dashboard key fields to set the three control-plane bootstrap credentials. They are bootstrap secrets and must be provisioned out-of-band.

## Provider keys

After the three Worker secrets are configured, unlock the dashboard using the API and approval tokens, open Providers & keys, and save the required external provider key. The Worker writes the key to the matching Worker Secret binding using the server-side Cloudflare API token.

Saving a key does not select that provider, change model routing, alter runtime switches, or start inference. Provider selection, production eligibility, entitlement and spend controls remain independent gates. Cloudflare Workers AI is not used for inference.

## Runtime invariants

The dashboard reports readiness and current planning/execution settings from /ready; it does not expose mutation controls for them. This implementation does not change:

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

Tests use isolated in-memory SQLite databases loaded from the committed D1 migrations. They do not connect to or mutate production D1.

## Legacy Node services

apps/control-plane, apps/worker, and apps/scheduler still contain PostgreSQL-backed legacy runtime paths. Their DATABASE_URL is not needed by the Cloudflare D1 dashboard. Keep those paths and their historical data intact until a separate parity-reviewed migration replaces them. Do not provision local PostgreSQL just to use the Cloudflare console.
