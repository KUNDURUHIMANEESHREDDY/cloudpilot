import { Pool } from "pg";
import type { AgentExecutionContext, AgentExecutor } from "./coordinator.js";
import type { ProviderRouter } from "../../providers/src/router.js";

interface StatusCount { status: string; count: string; }
interface ProviderStatus { provider: string; model: string; status: string; observed_at: Date; }

export class OperationsAgentExecutor implements AgentExecutor {
  readonly agentId = "site-reliability-engineer";
  readonly #pool: Pool;
  readonly #providers: ProviderRouter | undefined;
  constructor(connectionString: string,providers?: ProviderRouter) {
    if (!connectionString.trim()) throw new Error("DATABASE_URL is required");
    this.#pool = new Pool({ connectionString, max: 2, application_name: "cloudpilot-operations-agent" });
    this.#providers = providers;
  }
  async close(): Promise<void> { await this.#pool.end(); }

  async execute(context: AgentExecutionContext): Promise<unknown> {
    if (context.signal.aborted) throw context.signal.reason ?? new Error("Operations task cancelled");
    const allowed = new Set(["system.observe","incident.analyze","recovery.propose"]);
    if (context.step.capabilities.length === 0 || context.step.capabilities.some((capability) => !allowed.has(capability))) {
      throw new Error("Operations agent was asked to use an undeclared capability");
    }
    const [statuses, stale, approvals, providers, memory] = await Promise.all([
      this.#pool.query<StatusCount>("SELECT status,count(*)::text AS count FROM tasks GROUP BY status ORDER BY status"),
      this.#pool.query<{ count: string }>("SELECT count(*)::text AS count FROM tasks WHERE status='running' AND lease_until < now()"),
      this.#pool.query<{ count: string }>("SELECT count(*)::text AS count FROM approvals WHERE status='pending' AND expires_at > now()"),
      this.#pool.query<ProviderStatus>("SELECT DISTINCT ON(provider,model) provider,model,status,observed_at FROM provider_health ORDER BY provider,model,observed_at DESC"),
      this.#pool.query<{ count: string }>("SELECT count(*)::text AS count FROM memory_items WHERE retention_until IS NULL OR retention_until > now()")
    ]);
    if (context.signal.aborted) throw context.signal.reason ?? new Error("Operations task cancelled");
    const queue = Object.fromEntries(statuses.rows.map((row) => [row.status, Number(row.count)]));
    const staleLeases = Number(stale.rows[0]?.count ?? "0");
    const pendingApprovals = Number(approvals.rows[0]?.count ?? "0");
    const activeMemoryItems = Number(memory.rows[0]?.count ?? "0");
    const providerCircuits = this.#providers?.getCircuitStates() ?? [];
    const openCircuits = providerCircuits.filter((provider) => provider.state !== "closed");
    const findings: string[] = [];
    if (staleLeases > 0) findings.push(staleLeases + " task lease(s) are expired and need worker reconciliation");
    if ((queue.failed ?? 0) > 0) findings.push((queue.failed ?? 0) + " task(s) are in failed state");
    if (providers.rows.length === 0 && providerCircuits.length === 0) findings.push("No provider health observations or configured provider circuits are available");
    for (const circuit of openCircuits) findings.push("Provider " + circuit.provider + " circuit is " + circuit.state + (circuit.retryAt ? " until " + new Date(circuit.retryAt).toISOString() : ""));
    if (pendingApprovals > 0) findings.push(pendingApprovals + " owner approval(s) are pending");
    return {
      taskId: context.taskId,
      observedAt: new Date().toISOString(),
      taskCountsByStatus: queue,
      staleLeases,
      pendingApprovals,
      providerHealth: providers.rows.map((provider) => ({
        provider: provider.provider, model: provider.model,
        status: provider.status, observedAt: provider.observed_at.toISOString()
      })),
      activeMemoryItems,
      providerCircuits,
      findings,
      recoveryRecommendations: [
        ...(staleLeases > 0 ? ["Reconcile expired task leases; do not replay non-idempotent side effects without checking external operation IDs."] : []),
        ...((queue.failed ?? 0) > 0 ? ["Inspect failed task event histories and classify retryable versus terminal failures."] : []),
        ...(providers.rows.length === 0 && providerCircuits.length === 0 ? ["Configure a verified no-cost provider and record a health observation before enabling inference."] : []),
        ...openCircuits.map((provider) => "Wait for the " + provider.provider + " circuit cooldown or add another verified no-cost provider; paid fallback remains disabled.")
      ]
    };
  }
}
