import test from "node:test";
import assert from "node:assert/strict";
import {
  completeModel,
  isModelProviderConfigured,
  isProductionModelEnvironment,
  registerModelProviderAdapter,
  MODEL_PROVIDER_IDS,
  getModelProviderStatus,
} from "../src/model-provider.mjs";

test("CloudPilot model provider boundary has no Cloudflare model route", async () => {
  assert.equal(MODEL_PROVIDER_IDS.development, "nvidia-nim");
  assert.equal(MODEL_PROVIDER_IDS.production, "anthropic");
  assert.throws(
    () => registerModelProviderAdapter("cloudflare-workers-ai", {
      isConfigured: () => true,
      isProductionEligible: () => true,
      complete: async () => ({ output: "must not run" }),
    }),
    /Cloudflare-hosted model providers are not permitted/
  );

  const env = {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: "cloudflare-workers-ai",
    CLOUDPILOT_WORKERS_AI_ENABLED: "true",
    AI: { run: async () => ({ output: "must not run" }) },
  };
  assert.equal(isModelProviderConfigured(env), false);
  await assert.rejects(
    completeModel(env, { input: "test", maxOutputTokens: 8 }),
    /No configured, production-eligible external model provider is registered/
  );
});

test("production supports separately registered and eligible external providers", async () => {
  const providerId = "test-external-provider";
  registerModelProviderAdapter(providerId, {
    isConfigured: (env) => env.TEST_EXTERNAL_API_KEY === "configured",
    isProductionEligible: (env) => env.TEST_EXTERNAL_ENTITLEMENT === "verified",
    complete: async (_env, request) => ({
      output: "external:" + request.input,
      provider: providerId,
      model: "test-model",
    }),
  });

  const env = {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: providerId,
    TEST_EXTERNAL_API_KEY: "configured",
    TEST_EXTERNAL_ENTITLEMENT: "verified",
  };
  assert.equal(isProductionModelEnvironment(env), true);
  assert.equal(isModelProviderConfigured(env), true);
  const result = await completeModel(env, { input: "hello" });
  assert.equal(result.output, "external:hello");
  assert.equal(result.provider, providerId);
});

test("configured but unverified external provider cannot run in production", async () => {
  const providerId = "test-unverified-provider";
  registerModelProviderAdapter(providerId, {
    isConfigured: () => true,
    isProductionEligible: () => false,
    complete: async () => ({ output: "must not run" }),
  });

  const env = {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: providerId,
  };
  assert.equal(isModelProviderConfigured(env), false);
  await assert.rejects(
    completeModel(env, { input: "must not be sent" }),
    /No configured, production-eligible external model provider is registered/
  );
});

test("unknown production providers fail closed without inference", async () => {
  const env = {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: "not-registered",
  };
  assert.equal(isModelProviderConfigured(env), false);
  await assert.rejects(
    completeModel(env, { input: "must not be sent" }),
    /No configured, production-eligible external model provider is registered/
  );
});

test("an empty production provider is reported as unconfigured even when development-only NVIDIA secrets remain bound", async () => {
  const status = await getModelProviderStatus({
    CLOUDPILOT_ENV: "production",
    NVIDIA_NIM_API_KEY: "protected-development-secret",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
    CLOUDPILOT_MODEL_PLANNING_ENABLED: "true",
    CLOUDPILOT_MODEL_EXECUTION_ENABLED: "true",
    CLOUDPILOT_MODEL_CHAT_ENABLED: "true",
  }, true);
  assert.equal(status.status, "disabled");
  assert.equal(status.provider, "unconfigured");
  assert.equal(status.reason, "no_configured_production_external_provider");
  assert.equal(status.runtime_enabled, true);
  assert.equal(status.planning_enabled, true);
  assert.equal(status.execution_enabled, true);
  assert.equal(status.chat_enabled, true);
  assert.equal(status.production_eligible, false);
});


test("Anthropic is the registered production adapter and stays fail-closed without Console enrollment", () => {
  const base = {
    CLOUDPILOT_ENV: "production",
    CLOUDPILOT_MODEL_PROVIDER: "anthropic",
    CLOUDPILOT_MODEL_ID: "claude-sonnet-5-5",
    ANTHROPIC_MODEL_ID: "claude-sonnet-5-5",
    DB: { prepare() {} },
  };
  assert.equal(isModelProviderConfigured(base), false);
  const withKey = { ...base, ANTHROPIC_API_KEY: "test-anthropic-key-not-real" };
  assert.equal(isModelProviderConfigured(withKey), false, "a key alone must not bypass commercial terms/billing attestation");
  const enrolled = {
    ...withKey,
    ANTHROPIC_BILLING_AND_TERMS_ATTESTED: "ANTHROPIC_COMMERCIAL_PRODUCTION_CONFIRMED_V1",
  };
  assert.equal(isModelProviderConfigured(enrolled), true);
  assert.equal(isModelProviderConfigured({
    ...enrolled,
    CLOUDPILOT_MODEL_ID: "another-model",
  }), false);
});
