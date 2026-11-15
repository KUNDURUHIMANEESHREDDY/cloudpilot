import type { RiskLevel } from "../../contracts/src/index.js";

/**
 * Hard upper bound on how many delegation hops an agent chain may take below a
 * plan step. A delegated subtask itself runs with a delegation gateway, so the
 * bound applies recursively to the whole chain.
 */
export const MAX_DELEGATION_DEPTH = 3;

export interface DelegationRequest {
  delegateTo: string;
  objective: string;
  capabilities: readonly string[];
  risk: RiskLevel;
  maxDepth?: number;
}

/**
 * Tracks where a delegation gateway sits in the active agent chain. The ancestry
 * list contains every agent ID already executing above the current step, which
 * makes delegation cycles structurally impossible.
 */
export interface DelegationScope {
  readonly ancestry: readonly string[];
  readonly depth: number;
}

export const ROOT_DELEGATION_SCOPE: DelegationScope = Object.freeze({ ancestry: Object.freeze([]), depth: 0 });

export interface DelegationGateway {
  delegate(request: DelegationRequest): Promise<unknown>;
}

export class DelegationError extends Error {}

export function isRiskLevel(value: unknown): value is RiskLevel {
  return value === "low" || value === "medium" || value === "high" || value === "critical";
}

/** Validate an untrusted delegation request before the coordinator resolves it. */
export function validateDelegationRequest(request: unknown): DelegationRequest {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new DelegationError("Delegation request must be a JSON object");
  }
  const raw = request as Record<string, unknown>;
  if (typeof raw.delegateTo !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(raw.delegateTo)) {
    throw new DelegationError("Delegation target agent ID is invalid");
  }
  if (typeof raw.objective !== "string" || !raw.objective.trim() || raw.objective.length > 4000) {
    throw new DelegationError("Delegation objective is invalid");
  }
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || !raw.capabilities.every((capability) => typeof capability === "string")) {
    throw new DelegationError("Delegation must request at least one capability");
  }
  if (!isRiskLevel(raw.risk)) throw new DelegationError("Delegation risk classification is invalid");
  if (raw.maxDepth !== undefined && (!Number.isInteger(raw.maxDepth) || (raw.maxDepth as number) < 1)) {
    throw new DelegationError("Delegation maxDepth must be a positive integer");
  }
  return {
    delegateTo: raw.delegateTo,
    objective: raw.objective.trim(),
    capabilities: [...new Set(raw.capabilities as string[])],
    risk: raw.risk,
    ...(raw.maxDepth !== undefined ? { maxDepth: raw.maxDepth as number } : {})
  };
}

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export function riskRank(risk: RiskLevel): number { return RISK_RANK[risk]; }
