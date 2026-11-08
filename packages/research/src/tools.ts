import type { ToolGateway } from "../../security/src/tool-gateway.js";
import type { Action } from "../../policy/src/index.js";
import type { RiskLevel } from "../../contracts/src/index.js";
import type { TavilySearchProvider, SearchRequest } from "./tavily-search.js";
import { scoreOpportunity, type OpportunityCandidate } from "../../intelligence/src/opportunity-scoring.js";

export function registerResearchTools(gateway: ToolGateway, search: TavilySearchProvider): void {
  gateway.register<SearchRequest, unknown>({
    capability: "research.search",
    resource: (input) => "web-search:" + input.query.slice(0,300),
    action: (): Action => ({ kind: "external_search", estimatedCostInr: 0 }),
    risk: (): RiskLevel => "low",
    execute: (input, context) => search.search(input, context.signal)
  });
  gateway.register<{ candidate: OpportunityCandidate; asOf?: string }, unknown>({
    capability: "opportunity.score",
    resource: (input) => "opportunity:" + input.candidate.id,
    action: (): Action => ({ kind: "local_computation", estimatedCostInr: 0 }),
    risk: (): RiskLevel => "low",
    execute: (input) => scoreOpportunity(input.candidate, input.asOf ? new Date(input.asOf) : new Date())
  });
}
