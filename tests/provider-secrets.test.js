import test from "node:test";
import assert from "node:assert/strict";
import {
  CloudflareWorkerSecretManager,
  PROVIDER_SECRET_BINDINGS,
} from "../dist/apps/control-plane/src/provider-secrets.js";

const ACCOUNT = "e15f135fd5ae49e30f892777aebec675";
const TOKEN = "cloudflare-test-token-that-is-not-real-123456";

test("provider secret manager is disabled unless a scoped server-side token is configured", async () => {
  const manager = new CloudflareWorkerSecretManager({ accountId: ACCOUNT, apiToken: "" });
  assert.equal(manager.configured, false);
  await assert.rejects(manager.list(), /not configured/);
});

test("provider secret listing returns only binding names and configured booleans", async () => {
  const manager = new CloudflareWorkerSecretManager({
    accountId: ACCOUNT,
    apiToken: TOKEN,
    fetcher: async (url, init) => {
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + "/workers/scripts/cloudpilot-edge/secrets");
      assert.equal(init.method, "GET");
      assert.equal(init.headers.authorization, "Bearer " + TOKEN);
      return new Response(JSON.stringify({
        success: true,
        result: [{ name: "OPENAI_API_KEY", type: "secret_text", text: "must-not-be-returned" }],
      }), { status: 200 });
    },
  });
  const result = await manager.list();
  assert.equal(result.find((item) => item.provider === "openai").configured, true);
  assert.equal(result.find((item) => item.provider === "anthropic").configured, false);
  assert.equal(JSON.stringify(result).includes("must-not-be-returned"), false);
});

test("credential write uses a fixed Worker secret binding and never returns the secret value", async () => {
  const testCredential = ["test", "provider", "key", "not-real", "fixture", "123456"].join("-");
  let requestBody;
  const manager = new CloudflareWorkerSecretManager({
    accountId: ACCOUNT,
    apiToken: TOKEN,
    fetcher: async (url, init) => {
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + "/workers/scripts/cloudpilot-edge/secrets");
      assert.equal(init.method, "PUT");
      assert.equal(init.redirect, "error");
      requestBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ success: true, result: { name: "OPENAI_API_KEY" } }), { status: 200 });
    },
  });
  const result = await manager.put("openai", testCredential);
  assert.deepEqual(requestBody, { name: "OPENAI_API_KEY", type: "secret_text", text: testCredential });
  assert.deepEqual(result, { provider: "openai", binding: "OPENAI_API_KEY", configured: true });
  assert.equal(JSON.stringify(result).includes(testCredential), false);
  assert.equal(PROVIDER_SECRET_BINDINGS["custom-openai-compatible"], "CUSTOM_OPENAI_COMPATIBLE_API_KEY");
});

test("unknown providers and malformed keys are rejected before contacting Cloudflare", async () => {
  let calls = 0;
  const manager = new CloudflareWorkerSecretManager({
    accountId: ACCOUNT,
    apiToken: TOKEN,
    fetcher: async () => { calls += 1; return new Response("{}", { status: 200 }); },
  });
  await assert.rejects(manager.put("cloudflare-workers-ai", "valid-looking-key-123456"), /not supported/);
  await assert.rejects(manager.put("openai", "short"), /between 16 and 4096/);
  await assert.rejects(manager.put("openai", "key\r\nAuthorization: Bearer injected-secret"), /control characters/);
  assert.equal(calls, 0);
});

test("Cloudflare errors are sanitized and never include request secret values", async () => {
  const testCredential = ["test", "provider", "credential", "not-real", "value", "123456"].join("-");
  const manager = new CloudflareWorkerSecretManager({
    accountId: ACCOUNT,
    apiToken: TOKEN,
    fetcher: async () => new Response(JSON.stringify({
      success: false,
      errors: [{ message: "provider rejected secret " + testCredential }],
    }), { status: 403 }),
  });
  await assert.rejects(manager.put("openai", testCredential), (error) => {
    assert.equal(error.message.includes(testCredential), false);
    return /rejected/.test(error.message);
  });
});
