# CloudPilot

**An always-on autonomous AI engineering organization.**

CloudPilot is designed as a persistent, multi-agent organization that researches opportunities, plans work, executes software engineering, validates changes, operates its infrastructure, and continuously proposes improvements under explicit security and human-approval policies.

> **Delivery target:** complete production product. The implementation stages are an engineering sequence, not a feature-reduction plan.

## Non-negotiable product constraints

- ₹0 monthly operating ceiling. No paid API fallback, automatic paid upgrade, or unapproved spend.
- Private-by-default GitHub repositories and least-privilege credentials.
- Human approval for sensitive operations (production deploys, destructive changes, permission changes, external communications beyond policy, and any action that can incur cost).
- No simulated agents, fake provider calls, placeholder integrations, or hardcoded demo data presented as live capability.
- A single long-lived Git branch: `main`. Do not create feature, staging, release, or development branches.
- Telegram and WhatsApp/local-secure access must work independently of the web dashboard.
- The web dashboard is implementation stage 11 and must be built last.

## Product departments

1. **Autonomous organization:** research, planning, execution, delegation, coordination, evaluation, and continuous operation.
2. **Multi-agent workforce:** specialized agents with scoped tools, budgets, policies, delegation, and agent lifecycle management.
3. **Engineering:** repository discovery, issue planning, code changes, tests, static analysis, review, PR lifecycle, merge policy, and deployment.
4. **Intelligence:** trend discovery, competitor research, evidence collection, opportunity scoring, and daily recommendations.
5. **Innovation:** a new project candidate every 48 hours; build only when the evidence-backed quality score is at least 90/100.
6. **Self-evolution:** identify weaknesses, propose changes, implement only within policy/approval gates, validate, and rollback safely.
7. **Operations:** persistent state, scheduling, monitoring, incident response, recovery, audit, security, memory, and provider health/failover.
8. **Control center:** Telegram, WhatsApp Business Cloud API, local access, authenticated encrypted public access, and finally the web dashboard.

## Engineering sequence

See [docs/ROADMAP.md](docs/ROADMAP.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Current implementation status

This repository is being initialized. Requirements and architecture are being committed first. A documented design or interface is **not** evidence that the corresponding runtime capability is implemented. Every capability must have a real provider integration, persistent state, tests, operational telemetry, and an explicit status.

## Development

The intended runtime is TypeScript on Node.js 22+, with PostgreSQL as the durable system of record and a provider adapter boundary. The exact dependency and deployment choices must be verified against the ₹0 constraint before activation.

## Security

Never commit credentials, tokens, private keys, production data, or provider secrets. Use environment variables or a managed secret store. See [SECURITY.md](SECURITY.md).

## Local setup

Requirements: Node.js 22+, npm, and a PostgreSQL instance you control. The PostgreSQL database must be persistent and reachable from the API and worker.

1. Install dependencies: `npm install`.
2. Copy `.env.example` to `.env` and configure secrets through your local environment or secret manager.
3. Apply the schema: `npm run db:migrate`.
4. Set `CLOUDPILOT_OWNER_SUBJECT` and optionally `CLOUDPILOT_OWNER_DISPLAY_NAME`, then run `npm run db:bootstrap-owner`. Copy the emitted UUID into `CLOUDPILOT_OWNER_ID`.
5. Generate independent random values for `CONTROL_PLANE_API_TOKEN` and `CONTROL_PLANE_APPROVAL_TOKEN`.
6. Verify NVIDIA NIM's current no-cost entitlement and quotas before configuring its environment variables. Without that verification, the worker refuses to start.
7. Configure a GitHub App installation and repository allowlist to enable engineering agents. Without it, engineering tasks remain queued; the worker does not simulate GitHub actions.
8. Build and test: `npm test`.
9. Start the control plane: `npm run start:api`.
10. Start the worker separately: `npm run start:worker`.

The API binds to loopback by default. Do not expose it directly to the internet. Public access requires a TLS reverse proxy, strong network controls, and the documented API and step-up approval credentials.

## Current implementation boundary

The repository contains working code foundations for durable task storage, task/event history, lease-based workers, department-scoped planning, specialist coordination, owner approvals, persistent memory, an INR 0 provider guard, an NVIDIA NIM adapter, and a GitHub App adapter. These have not yet been validated against your live PostgreSQL, NVIDIA, or GitHub App credentials. Research, innovation scheduling, WhatsApp, full operations automation, and the final dashboard remain to be implemented. See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md).
