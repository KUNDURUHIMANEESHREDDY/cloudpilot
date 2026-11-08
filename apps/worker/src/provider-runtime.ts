import { NvidiaNimProvider } from "../../../packages/providers/src/nvidia-nim.js";
import { OpenAICompatibleProvider } from "../../../packages/providers/src/openai-compatible.js";
import { ProviderRouter, type ZeroCostProvider } from "../../../packages/providers/src/router.js";
import { PostgresProviderQuota } from "../../../packages/storage/src/provider-quota.js";
import { PostgresProviderHealthStore } from "../../../packages/storage/src/provider-health.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required");
  return value.trim();
}
function positiveInteger(name: string): number {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(name + " must be a positive integer");
  return value;
}
const SECONDARY_PROVIDER_FIELDS = [
  "SECONDARY_PROVIDER_ID",
  "SECONDARY_PROVIDER_BASE_URL",
  "SECONDARY_PROVIDER_API_KEY",
  "SECONDARY_PROVIDER_MODEL",
  "SECONDARY_PROVIDER_FREE_TIER_VERIFIED_AT",
  "SECONDARY_PROVIDER_MONTHLY_REQUEST_CAP",
  "SECONDARY_PROVIDER_MONTHLY_TOKEN_CAP"
] as const;
function hasAnySecondaryProviderConfig(): boolean {
  return SECONDARY_PROVIDER_FIELDS.some((name) => Boolean(process.env[name]?.trim()));
}

export function createProviderRuntime(): {
  router: ProviderRouter;
  close: () => Promise<void>;
} {
  const databaseUrl = required("DATABASE_URL");
  const quotas: PostgresProviderQuota[] = [];
  const health = new PostgresProviderHealthStore(databaseUrl);
  try {
    const nimQuota = new PostgresProviderQuota(databaseUrl,{
      requests:positiveInteger("NVIDIA_NIM_MONTHLY_REQUEST_CAP"),
      tokens:positiveInteger("NVIDIA_NIM_MONTHLY_TOKEN_CAP")
    });
    quotas.push(nimQuota);
    const nim = new NvidiaNimProvider({
      apiKey:required("NVIDIA_NIM_API_KEY"),
      model:required("NVIDIA_NIM_MODEL"),
      freeTierVerifiedAt:required("NVIDIA_NIM_FREE_TIER_VERIFIED_AT"),
      ...(process.env.NVIDIA_NIM_BASE_URL?.trim() ? { baseUrl:process.env.NVIDIA_NIM_BASE_URL.trim() } : {})
    },nimQuota);
    const providers: ZeroCostProvider[] = [nim];

    if (hasAnySecondaryProviderConfig()) {
      const providerId = required("SECONDARY_PROVIDER_ID");
      const quota = new PostgresProviderQuota(databaseUrl,{
        requests:positiveInteger("SECONDARY_PROVIDER_MONTHLY_REQUEST_CAP"),
        tokens:positiveInteger("SECONDARY_PROVIDER_MONTHLY_TOKEN_CAP")
      },providerId);
      quotas.push(quota);
      providers.push(new OpenAICompatibleProvider({
        id:providerId,
        baseUrl:required("SECONDARY_PROVIDER_BASE_URL"),
        apiKey:required("SECONDARY_PROVIDER_API_KEY"),
        model:required("SECONDARY_PROVIDER_MODEL"),
        freeTierVerifiedAt:required("SECONDARY_PROVIDER_FREE_TIER_VERIFIED_AT")
      },quota));
    }

    const router = new ProviderRouter(providers,{ onHealth:(event) => health.record(event) });
    return {
      router,
      close:async () => { await Promise.all([...quotas.map((quota) => quota.close()),health.close()]); }
    };
  } catch (error) {
    void Promise.all([...quotas.map((quota) => quota.close()),health.close()]).catch(() => undefined);
    throw error;
  }
}
