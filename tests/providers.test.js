import test from "node:test";
import assert from "node:assert/strict";
import { ProviderRouter } from "../dist/packages/providers/src/router.js";

const request = { input: "test", maxOutputTokens: 20, estimatedCostInr: 0 };
function response() {
  return { output: "ok", provider: "nvidia-nim", model: "stepfun-ai/step-5-preview" };
}
function fakeProvider(complete, zeroCostAuthorized = true) {
  return { id: "nvidia-nim", zeroCostAuthorized, model: "stepfun-ai/step-5-preview", complete };
}

test("provider router rejects all positive-cost requests", async () => {
  const router = new ProviderRouter([fakeProvider(async () => response())]);
  await assert.rejects(() => router.complete({ ...request, estimatedCostInr: 0.01 }), /INR 0 ceiling/);
});

test("provider router refuses to run without an authorized no-cost provider", async () => {
  const router = new ProviderRouter([fakeProvider(async () => response(), false)]);
  await assert.rejects(() => router.complete(request), /No verified no-cost provider/);
});

test("provider router rejects every alternate provider, model, or provider list", () => {
  assert.throws(() => new ProviderRouter([
    fakeProvider(async () => response()),
    { id: "backup", zeroCostAuthorized: true, model: "stepfun-ai/step-5-preview", complete: async () => response() }
  ]), /exactly one inference provider.*provider failover is prohibited/);
  assert.throws(() => new ProviderRouter([
    { ...fakeProvider(async () => response()), model: "another/model" }
  ]), /accepts only NVIDIA NIM stepfun-ai\/step-5-preview/);
  assert.throws(() => new ProviderRouter([
    { ...fakeProvider(async () => response()), id: "groq" }
  ]), /accepts only NVIDIA NIM stepfun-ai\/step-5-preview/);
});

test("provider circuit opens after repeated failures and never fails over", async () => {
  let providerCalls = 0;
  const router = new ProviderRouter([
    fakeProvider(async () => { providerCalls += 1; throw new Error("offline"); })
  ], { failureThreshold: 2, cooldownMs: 1000, now: () => 1000 });
  await assert.rejects(() => router.complete(request), AggregateError);
  await assert.rejects(() => router.complete(request), AggregateError);
  await assert.rejects(() => router.complete(request), AggregateError);
  assert.equal(providerCalls, 2);
  assert.equal(router.getCircuitStates()[0].state, "open");
});

test("provider circuit permits a half-open probe after cooldown and recovers", async () => {
  let now = 1000;
  let calls = 0;
  const router = new ProviderRouter([
    fakeProvider(async () => {
      calls += 1;
      if (calls <= 2) throw new Error("temporary outage");
      return response();
    })
  ], { failureThreshold: 2, cooldownMs: 1000, now: () => now });
  await assert.rejects(() => router.complete(request), AggregateError);
  await assert.rejects(() => router.complete(request), AggregateError);
  assert.equal(router.getCircuitStates()[0].state, "open");
  now = 2001;
  const result = await router.complete(request);
  assert.equal(result.provider, "nvidia-nim");
  assert.equal(router.getCircuitStates()[0].state, "closed");
  assert.equal(router.getCircuitStates()[0].consecutiveFailures, 0);
});

test("only one half-open provider probe runs at a time", async () => {
  let now = 1000;
  let calls = 0;
  let releaseProbe;
  const router = new ProviderRouter([
    fakeProvider(async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporary outage");
      return await new Promise((resolve) => { releaseProbe = () => resolve(response()); });
    })
  ], { failureThreshold: 1, cooldownMs: 1000, now: () => now });
  await assert.rejects(() => router.complete(request), AggregateError);
  now = 2001;
  const probe = router.complete(request);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(() => router.complete(request), AggregateError);
  assert.equal(calls, 2);
  releaseProbe?.();
  const result = await probe;
  assert.equal(result.provider, "nvidia-nim");
  assert.equal(router.getCircuitStates()[0].state, "closed");
});

test("provider health events persist sanitized success and failure status", async () => {
  const events = [];
  let calls = 0;
  const router = new ProviderRouter([
    fakeProvider(async () => {
      calls += 1;
      if (calls === 1) throw new Error("sensitive provider response details");
      return response();
    })
  ], { onHealth: async (event) => { events.push(event); } });
  await assert.rejects(() => router.complete(request), AggregateError);
  await router.complete(request);
  assert.equal(events.length, 2);
  assert.equal(events[0].status, "degraded");
  assert.equal(events[0].failureReason, "provider_request_failed");
  assert.equal("sensitive provider response details".includes(events[0].failureReason), false);
  assert.equal(events[1].status, "healthy");
  assert.equal(events[1].model, "stepfun-ai/step-5-preview");
});
