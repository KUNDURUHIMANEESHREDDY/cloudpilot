import { ApprovalStore } from "../../../packages/storage/src/approvals.js";
import { PostgresSearchQuota } from "../../../packages/storage/src/search-quota.js";
import { ToolGateway } from "../../../packages/security/src/tool-gateway.js";
import { TavilySearchProvider } from "../../../packages/research/src/tavily-search.js";
import { registerResearchTools } from "../../../packages/research/src/tools.js";
import { SearchEvidenceRegistry } from "../../../packages/research/src/evidence-registry.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required for intelligence runtime");
  return value.trim();
}
function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 900) throw new Error(name + " must be between 1 and 900");
  return value;
}

export function createResearchRuntime(): { provider: TavilySearchProvider; gateway: ToolGateway; close: () => Promise<void> } {
  const databaseUrl = required("DATABASE_URL");
  const quota = new PostgresSearchQuota(databaseUrl);
  const approvals = new ApprovalStore(databaseUrl);
  try {
    const provider = new TavilySearchProvider({
      apiKey: required("TAVILY_API_KEY"),
      quota,
      requestCap: positiveInteger("TAVILY_MONTHLY_REQUEST_CAP",800),
      creditCap: positiveInteger("TAVILY_MONTHLY_CREDIT_CAP",800),
      paygDisabledConfirmed: process.env.TAVILY_PAYG_DISABLED_CONFIRMED === "true"
    });
    const gateway = new ToolGateway(databaseUrl,approvals);
    const evidence = new SearchEvidenceRegistry();
    registerResearchTools(gateway,provider,evidence);
    return {
      provider,gateway,
      close: async () => { await gateway.close(); await approvals.close(); await quota.close(); }
    };
  } catch (error) {
    void Promise.all([approvals.close(),quota.close()]);
    throw error;
  }
}
