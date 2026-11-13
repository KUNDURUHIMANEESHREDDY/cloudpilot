import { NvidiaNimProvider } from "../../../packages/providers/src/nvidia-nim.js";
import { ProviderRouter } from "../../../packages/providers/src/router.js";
import { PostgresProviderQuota } from "../../../packages/storage/src/provider-quota.js";
import { PostgresProviderHealthStore } from "../../../packages/storage/src/provider-health.js";

const NIM_MODEL = "stepfun-ai/step-5-preview";
const NIM_PROVIDER_FIELDS = [
  "NVIDIA_NIM_API_KEY",
  "NVIDIA_NIM_MODEL",
  "NVIDIA_NIM_FREE_TIER_VERIFIED_AT",
  "NVIDIA_NIM_MONTHLY_REQUEST_CAP",
  "NVIDIA_NIM_MONTHLY_TOKEN_CAP"
] as const;
const FORBIDDEN_PROVIDER_PREFIXES = ["SECONDARY_PROVIDER_", "GROQ_", "OPENAI_COMPATIBLE_"];

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required");
  return value.trim();
}

function positiveInteger(name: string): number {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(name + " must be a positive integer");
  }
  return value;
}

export function hasAnyNimConfig(): boolean {
  return NIM_PROVIDER_FIELDS.some((name) => Boolean(process.env[name]?.trim()));
}

export function hasCompleteNimConfig(): boolean {
  return NIM_PROVIDER_FIELDS.every((name) => Boolean(process.env[name]?.trim()));
}

function rejectAlternateProviderConfig(): void {
  const configured = Object.keys(process.env).filter((name) =>
    FORBIDDEN_PROVIDER_PREFIXES.some((prefix) => name.startsWith(prefix) && Boolean(process.env[name]?.trim()))
  );
  if (configured.length) {
    throw new Error("CloudPilot is locked to NVIDIA NIM stepfun-ai/step-5-preview; alternate provider configuration is prohibited");
  }
}

/**
 * Builds a single-provider runtime. The router receives exactly one pinned NVIDIA
 * Step-5 provider; alternate providers and cross-provider failover are prohibited.
 * A control-plane-only deployment may omit all NIM settings and starts fail-closed.
 */
export function createProviderRuntime(): {
  router: ProviderRouter;
  close: () => Promise<void>;
} | undefined {
  rejectAlternateProviderConfig();
  if (!hasAnyNimConfig()) return undefined;
  if (!hasCompleteNimConfig()) {
    throw new Error("NVIDIA NIM configuration is partial; provide all required NVIDIA_NIM fields or leave all unset");
  }
  if (required("NVIDIA_NIM_MODEL") !== NIM_MODEL) {
    throw new Error("CloudPilot is locked to NVIDIA NIM stepfun-ai/step-5-preview; alternate models are prohibited");
  }

  const databaseUrl = required("DATABASE_URL");
  const quota = new PostgresProviderQuota(databaseUrl, {
    requests: positiveInteger("NVIDIA_NIM_MONTHLY_REQUEST_CAP"),
    tokens: positiveInteger("NVIDIA_NIM_MONTHLY_TOKEN_CAP")
  });
  const health = new PostgresProviderHealthStore(databaseUrl);
  try {
    const provider = new NvidiaNimProvider({
      apiKey: required("NVIDIA_NIM_API_KEY"),
      model: NIM_MODEL,
      freeTierVerifiedAt: required("NVIDIA_NIM_FREE_TIER_VERIFIED_AT"),
      ...(process.env.NVIDIA_NIM_BASE_URL?.trim() ? { baseUrl: process.env.NVIDIA_NIM_BASE_URL.trim() } : {})
    }, quota);
    const router = new ProviderRouter([provider], {
      onHealth: (event) => health.record(event)
    });
    return {
      router,
      close: async () => { await Promise.all([quota.close(), health.close()]); }
    };
  } catch (error) {
    void Promise.all([quota.close(), health.close()]).catch(() => undefined);
    throw error;
  }
}
