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
