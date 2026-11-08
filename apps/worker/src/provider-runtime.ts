import { PostgresProviderQuota } from "../../../packages/storage/src/provider-quota.js";
import { PostgresProviderHealthStore } from "../../../packages/storage/src/provider-health.js";
import { NvidiaNimProvider } from "../../../packages/providers/src/nvidia-nim.js";
import { ProviderRouter } from "../../../packages/providers/src/router.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required; provider runtime will not start without verified configuration");
  return value.trim();
}
function positiveInteger(name: string): number {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(name + " must be a positive integer");
  return value;
}

export function createProviderRuntime(): { router: ProviderRouter; close: () => Promise<void> } {
  const databaseUrl = required("DATABASE_URL");
  const quota = new PostgresProviderQuota(databaseUrl, {
    requests: positiveInteger("NVIDIA_NIM_MONTHLY_REQUEST_CAP"),
    tokens: positiveInteger("NVIDIA_NIM_MONTHLY_TOKEN_CAP")
  });
  const health = new PostgresProviderHealthStore(databaseUrl);
  try {
    const nim = new NvidiaNimProvider({
      apiKey: required("NVIDIA_NIM_API_KEY"),
      model: required("NVIDIA_NIM_MODEL"),
      ...(process.env.NVIDIA_NIM_BASE_URL ? { baseUrl: process.env.NVIDIA_NIM_BASE_URL } : {}),
      freeTierVerifiedAt: required("NVIDIA_NIM_FREE_TIER_VERIFIED_AT")
    }, quota);
    const router = new ProviderRouter([nim],{ onHealth:(event) => health.record(event) });
    return { router, close: async () => { await Promise.all([quota.close(),health.close()]); } };
  } catch (error) {
    void Promise.all([quota.close(),health.close()]);
    throw error;
  }
}
