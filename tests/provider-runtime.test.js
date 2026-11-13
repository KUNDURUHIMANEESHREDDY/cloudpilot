import test from "node:test";
import assert from "node:assert/strict";
import { createProviderRuntime, hasAnyNimConfig } from "../dist/apps/worker/src/provider-runtime.js";

function withEnv(values, callback) {
  const keys = new Set([...Object.keys(values), "DATABASE_URL", "NVIDIA_NIM_API_KEY", "NVIDIA_NIM_MODEL",
    "NVIDIA_NIM_FREE_TIER_VERIFIED_AT", "NVIDIA_NIM_MONTHLY_REQUEST_CAP", "NVIDIA_NIM_MONTHLY_TOKEN_CAP",
    "SECONDARY_PROVIDER_API_KEY", "GROQ_API_KEY", "OPENAI_COMPATIBLE_API_KEY"]);
  const previous = new Map([...keys].map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  try { return callback(); }
  finally {
    for (const key of keys) {
      if (previous.get(key) === undefined) delete process.env[key];
      else process.env[key] = previous.get(key);
    }
  }
}

test("worker provider runtime rejects every configured alternate provider", () => {
  for (const key of ["SECONDARY_PROVIDER_API_KEY", "GROQ_API_KEY", "OPENAI_COMPATIBLE_API_KEY"]) {
    withEnv({ [key]: "configured" }, () => {
      assert.throws(() => createProviderRuntime(), /alternate provider configuration is prohibited/);
    });
  }
});

test("worker provider runtime rejects every model except Step-5 before opening storage", () => {
  withEnv({
    NVIDIA_NIM_API_KEY: "test-secret",
    NVIDIA_NIM_MODEL: "z-ai/glm-5-3-flash",
    NVIDIA_NIM_FREE_TIER_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_MONTHLY_REQUEST_CAP: "10",
    NVIDIA_NIM_MONTHLY_TOKEN_CAP: "20000"
  }, () => {
    assert.equal(hasAnyNimConfig(), true);
    assert.throws(() => createProviderRuntime(), /locked to NVIDIA NIM stepfun-ai\/step-5-preview/);
  });
});

test("worker provider runtime remains optional and fail-closed when no provider is configured", () => {
  withEnv({}, () => {
    assert.equal(hasAnyNimConfig(), false);
    assert.equal(createProviderRuntime(), undefined);
  });
});
