import type { ProviderRequest, ProviderResponse } from "../../contracts/src/index.js";

export interface ZeroCostProvider {
  readonly id: string;
  readonly zeroCostAuthorized: boolean;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}

/** Sequential failover across explicitly authorized no-cost providers only. */
export class ProviderRouter {
  readonly #providers: readonly ZeroCostProvider[];
  constructor(providers: readonly ZeroCostProvider[]) {
    this.#providers = [...providers];
  }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    if (request.estimatedCostInr !== 0) throw new Error("Provider router blocks all positive-cost requests under the INR 0 ceiling");
    const eligible = this.#providers.filter((provider) => provider.zeroCostAuthorized);
    if (eligible.length === 0) throw new Error("No verified no-cost provider is configured; task must pause without paid fallback");
    const failures: string[] = [];
    for (const provider of eligible) {
      try { return await provider.complete(request); }
      catch (error) {
        failures.push(provider.id + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new AggregateError(failures.map((message) => new Error(message)), "All configured no-cost providers failed; no paid fallback was attempted");
  }
}
