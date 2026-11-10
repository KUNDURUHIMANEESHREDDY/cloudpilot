import test from "node:test";
import assert from "node:assert/strict";
import { completeNvidiaNim, NVIDIA_NIM_LIMITS } from "../src/nvidia-nim.mjs";

const request = { input: "hello", maxOutputTokens: 100, estimatedCostInr: 0 };

test("keeps inference disabled when free-tier verification is missing", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("must not be called"); };
  try {
    await assert.rejects(
      completeNvidiaNim({ NVIDIA_NIM_API_KEY: "test", NVIDIA_NIM_MODEL: "test-model" , DB: {} }, request),
      /owner-confirmed production entitlement marker is missing or expired/
    );
    assert.equal(fetchCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("keeps inference disabled when the Worker secret is missing", async () => {
  const verifiedAt = new Date().toISOString();
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("must not be called"); };
  try {
    await assert.rejects(
      completeNvidiaNim({ NVIDIA_NIM_FREE_TIER_VERIFIED_AT: verifiedAt, NVIDIA_NIM_MODEL: "test-model", DB: {} }, request),
      /Worker secret NVIDIA_NIM_API_KEY is missing/
    );
    assert.equal(fetchCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("removes arbitrary CloudPilot daily caps while retaining per-request safety bounds", () => {
  assert.equal(NVIDIA_NIM_LIMITS.maxRequestsPerDay, Number.MAX_SAFE_INTEGER);
  assert.equal(NVIDIA_NIM_LIMITS.maxTokensPerDay, Number.MAX_SAFE_INTEGER);
  assert.equal(NVIDIA_NIM_LIMITS.maxInputBytes, 8000);
  assert.equal(NVIDIA_NIM_LIMITS.maxOutputTokens, 1000);
  assert.equal(NVIDIA_NIM_LIMITS.maxTimeoutMs, 30000);
});
