import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_PROVIDER_CATALOG,
  assertRegisteredModelProvider,
  getModelProviderDefinition,
  listModelProviderDefinitions,
  normalizeModelProviderId,
  validateCustomModelEndpoint,
} from "../src/model-provider-catalog.mjs";
import { getRegisteredModelProviderCatalog } from "../src/model-provider.mjs";

test("catalog registers the requested external provider families", () => {
  assert.deepEqual(
    listModelProviderDefinitions().map((provider) => provider.id),
    ["openai", "anthropic", "google-gemini", "openrouter", "nvidia-nim", "custom-openai-compatible"],
  );
  assert.equal(MODEL_PROVIDER_CATALOG.length, 6);
  assert.equal(getModelProviderDefinition("anthropic").endpoint, "https://api.anthropic.com");
  assert.equal(getModelProviderDefinition("nvidia-nim").productionEligibleByDefault, false);
});

test("provider IDs are normalized and Cloudflare-hosted models are rejected", () => {
  assert.equal(normalizeModelProviderId("  OPENAI "), "openai");
  assert.throws(() => normalizeModelProviderId("cloudflare-workers-ai"), /not permitted/i);
  assert.throws(() => assertRegisteredModelProvider("unknown-provider"), /not in the supported registry/i);
});

test("custom OpenAI-compatible endpoints require a safe HTTPS origin", () => {
  assert.equal(
    validateCustomModelEndpoint("https://models.example.net/v1/"),
    "https://models.example.net/v1",
  );
  for (const endpoint of [
    "http://models.example.net/v1",
    "https://user:password@models.example.net/v1",
    "https://models.example.net/v1?token=secret",
    "https://localhost/v1",
    "https://127.0.0.1/v1",
    "https://8.8.8.8/v1",
    "https://[::1]/v1",
    "https://10.0.0.8/v1",
    "https://metadata.google.internal/v1",
    "https://api.workers.dev/v1",
    "https://gateway.ai.cloudflare.com/v1",
  ]) {
    assert.throws(() => validateCustomModelEndpoint(endpoint));
  }
});

test("all supported external provider families have concrete adapters while NVIDIA remains separately restricted", () => {
  const status = getRegisteredModelProviderCatalog();
  const byId = new Map(status.map((provider) => [provider.id, provider]));
  for (const id of ["anthropic", "openai", "google-gemini", "openrouter", "custom-openai-compatible", "nvidia-nim"]) {
    assert.equal(byId.get(id).adapter_status, "registered");
  }
  assert.equal(byId.get("nvidia-nim").production_restriction, "developer-preview-is-not-production-entitlement");
  assert.equal(status.every((provider) => provider.production_eligible_by_default === false), true);
});
