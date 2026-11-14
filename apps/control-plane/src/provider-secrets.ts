const API_ORIGIN = "https://api.cloudflare.com/client/v4";
const SCRIPT_NAME = "cloudpilot-edge";

type SecretApiResponse = { success?: boolean; result?: unknown };
type ProviderCredentialStatus = { provider: string; binding: string; configured: boolean };

export const PROVIDER_SECRET_BINDINGS: Readonly<Record<string, string>> = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "google-gemini": "GOOGLE_GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "nvidia-nim": "NVIDIA_NIM_API_KEY",
  "custom-openai-compatible": "CUSTOM_OPENAI_COMPATIBLE_API_KEY",
});

export class CloudflareWorkerSecretManager {
  #apiToken: string;
  #fetcher: typeof fetch;
  readonly accountId: string;
  readonly configured: boolean;

  constructor(options: { accountId?: string; apiToken?: string; fetcher?: typeof fetch }) {
    this.accountId = String(options.accountId || "").trim();
    this.#apiToken = String(options.apiToken || "");
    this.#fetcher = options.fetcher ?? fetch;
    this.configured = /^[a-f0-9]{32}$/i.test(this.accountId) && this.#apiToken.length >= 32;
  }

  async #request(method: "GET" | "PUT", path: string, body?: Record<string, string>): Promise<unknown> {
    if (!this.configured) throw new Error("Cloudflare Worker secret management is not configured");
    let response: Response;
    try {
      response = await this.#fetcher(API_ORIGIN + path, {
        method,
        headers: {
          authorization: "Bearer " + this.#apiToken,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new Error("Cloudflare Worker secret operation failed; secret value was not logged");
    }
    let payload: SecretApiResponse;
    try { payload = await response.json() as SecretApiResponse; }
    catch { throw new Error("Cloudflare Worker secret API returned an invalid response"); }
    if (!response.ok || payload?.success !== true) {
      throw new Error("Cloudflare Worker secret operation was rejected (HTTP " + response.status + ")");
    }
    return payload.result;
  }

  async list(): Promise<ProviderCredentialStatus[]> {
    const result = await this.#request(
      "GET",
      "/accounts/" + this.accountId + "/workers/scripts/" + SCRIPT_NAME + "/secrets",
    );
    const secretItems = Array.isArray(result) ? result as Array<{ name?: unknown }> : [];
    const names = new Set(secretItems.map((item) => String(item?.name || "")));
    return Object.entries(PROVIDER_SECRET_BINDINGS).map(([provider, binding]) => ({
      provider,
      binding,
      configured: names.has(binding),
    }));
  }

  async put(provider: string, apiKey: string): Promise<ProviderCredentialStatus> {
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_SECRET_BINDINGS, provider)) {
      throw new Error("Provider is not supported for credential management");
    }
    const binding = PROVIDER_SECRET_BINDINGS[provider];
    if (typeof binding !== "string") throw new Error("Provider is not supported for credential management");
    if (typeof apiKey !== "string" || apiKey.trim().length < 16 || apiKey.length > 4096) {
      throw new Error("API key must be between 16 and 4096 characters");
    }
    if (/[\u0000-\u001f\u007f]/.test(apiKey)) throw new Error("API key must not contain control characters");
    await this.#request(
      "PUT",
      "/accounts/" + this.accountId + "/workers/scripts/" + SCRIPT_NAME + "/secrets",
      { name: binding, type: "secret_text", text: apiKey.trim() },
    );
    return { provider, binding, configured: true };
  }
}
