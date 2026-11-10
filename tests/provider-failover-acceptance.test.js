import test from "node:test";
import assert from "node:assert/strict";
import { ProviderRouter } from "../dist/packages/providers/src/router.js";

const request = {
  input: "Verify provider failover.",
  systemPrompt: "Be concise.",
  maxOutputTokens: 64,
  estimatedCostInr: 0
};

function provider(id, complete, zeroCostAuthorized = true) {
  return { id, model: id + "-model", zeroCostAuthorized, complete };
}

test("NVIDIA NIM failure falls through to an explicitly authorized no-cost secondary provider", async () => {
  const attempts = [];
  const health = [];
  const nim = provider("nvidia-nim", async () => {
    attempts.push("nvidia-nim");
    throw new Error("simulated NIM timeout");
  });
  const secondary = provider("secondary-free", async () => {
    attempts.push("secondary-free");
    return { output: "secondary response", provider: "secondary-free", model: "secondary-model" };
  });
  const router = new ProviderRouter([nim, secondary], {
    onHealth: async (event) => { health.push(event); }
  });

  const result = await router.complete(request);
  assert.equal(result.output, "secondary response");
  assert.deepEqual(attempts, ["nvidia-nim", "secondary-free"]);
  assert.deepEqual(health.map((event) => [event.provider, event.status]), [
    ["nvidia-nim", "degraded"],
    ["secondary-free", "healthy"]
  ]);
  assert.equal(health[0].failureReason, "provider_request_failed");
  assert.equal(JSON.stringify(health).includes("simulated NIM timeout"), false);
});

test("router never dispatches to an unverified or unauthorized provider", async () => {
  let calls = 0;
  const unverified = provider("unverified-secondary", async () => {
    calls += 1;
    return { output: "must not run", provider: "unverified-secondary", model: "model" };
  }, false);
  const router = new ProviderRouter([unverified]);
  await assert.rejects(() => router.complete(request), /No verified no-cost provider is configured/);
  assert.equal(calls, 0);
});

test("router rejects positive-cost work before dispatching to any provider", async () => {
  let calls = 0;
  const router = new ProviderRouter([provider("nvidia-nim", async () => {
    calls += 1;
    return { output: "must not run", provider: "nvidia-nim", model: "model" };
  })]);
  await assert.rejects(() => router.complete({ ...request, estimatedCostInr: 0.01 }), /INR 0 ceiling/);
  assert.equal(calls, 0);
});

test("provider circuit opens after repeated failures and permits one half-open recovery probe", async () => {
  let now = 1_800_000_000_000;
  let calls = 0;
  let shouldFail = true;
  const onlyProvider = provider("nvidia-nim", async () => {
    calls += 1;
    if (shouldFail) throw new Error("simulated outage");
    return { output: "recovered", provider: "nvidia-nim", model: "nim-model" };
  });
  const router = new ProviderRouter([onlyProvider], {
    failureThreshold: 3,
    cooldownMs: 1_000,
    now: () => now
  });

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => router.complete(request), /All configured no-cost providers failed/);
  }
  assert.equal(calls, 3);
  assert.equal(router.getCircuitStates()[0].state, "open");
  await assert.rejects(() => router.complete(request), /All configured no-cost providers failed/);
  assert.equal(calls, 3);

  now += 1_001;
  shouldFail = false;
  const recovered = await router.complete(request);
  assert.equal(recovered.output, "recovered");
  assert.equal(calls, 4);
  assert.equal(router.getCircuitStates()[0].state, "closed");
  assert.equal(router.getCircuitStates()[0].consecutiveFailures, 0);
});

test("a failed provider-health persistence callback does not break inference routing", async () => {
  const router = new ProviderRouter([
    provider("nvidia-nim", async () => ({
      output: "healthy response", provider: "nvidia-nim", model: "nim-model"
    }))
  ], {
    onHealth: async () => { throw new Error("database temporarily unavailable"); }
  });
  const result = await router.complete(request);
  assert.equal(result.output, "healthy response");
});
