const DEFINITIONS = [
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai-chat-completions",
    endpoint: "https://api.openai.com/v1",
    credentialBinding: "OPENAI_API_KEY",
    endpointMode: "fixed",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
  },
  {
    id: "anthropic",
    name: "Anthropic",
    protocol: "anthropic-messages",
    endpoint: "https://api.anthropic.com",
    credentialBinding: "ANTHROPIC_API_KEY",
    endpointMode: "fixed",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
  },
  {
    id: "google-gemini",
    name: "Google Gemini",
    protocol: "google-generative-language",
    endpoint: "https://generativelanguage.googleapis.com",
    credentialBinding: "GOOGLE_GEMINI_API_KEY",
    endpointMode: "fixed",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai-chat-completions",
    endpoint: "https://openrouter.ai/api/v1",
    credentialBinding: "OPENROUTER_API_KEY",
    endpointMode: "fixed",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
  },
  {
    id: "nvidia-nim",
    name: "NVIDIA NIM",
    protocol: "openai-chat-completions",
    endpoint: "https://integrate.api.nvidia.com",
    credentialBinding: "NVIDIA_NIM_API_KEY",
    endpointMode: "fixed",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
    productionRestriction: "developer-preview-is-not-production-entitlement",
  },
  {
    id: "custom-openai-compatible",
    name: "Custom OpenAI-compatible endpoint",
    protocol: "openai-chat-completions",
    endpoint: null,
    endpointMode: "owner-supplied-https",
    credentialBinding: "CUSTOM_OPENAI_COMPATIBLE_API_KEY",
    productionEligibleByDefault: false,
    billingControlsRequired: true,
  },
];

const BLOCKED_HOST_SUFFIXES = Object.freeze([
  "localhost",
  "local",
  "internal",
  "workers.dev",
  "workers.ai",
  "cloudflare.com",
]);

const BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "gateway.ai.cloudflare.com",
]);

const definitions = new Map(DEFINITIONS.map((item) => [item.id, Object.freeze(item)]));

export function normalizeModelProviderId(value) {
  const id = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
    throw new Error("Model provider ID is invalid");
  }
  if (id.includes("cloudflare") || id.includes("workers-ai")) {
    throw new Error("Cloudflare-hosted model providers are not permitted");
  }
  return id;
}

export function getModelProviderDefinition(providerId) {
  const id = normalizeModelProviderId(providerId);
  return definitions.get(id) || null;
}

export function listModelProviderDefinitions() {
  return DEFINITIONS.map((item) => ({ ...item }));
}

export function validateCustomModelEndpoint(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) {
    throw new Error("Custom model endpoint must be a valid HTTPS URL");
  }
  let url;
  try { url = new URL(value.trim()); }
  catch { throw new Error("Custom model endpoint must be a valid HTTPS URL"); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Custom model endpoint must use HTTPS and must not contain credentials, query parameters, or fragments");
  }
  if (!host || isIpLiteral || host === "localhost" || host.endsWith(".localhost")
      || BLOCKED_HOSTS.has(host)
      || BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith("." + suffix))
      || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
      || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || host === "::1" || host.startsWith("fc") || host.startsWith("fd")) {
    throw new Error("Custom model endpoint host is not permitted");
  }
  return url.origin + url.pathname.replace(/\/$/, "");
}

export function assertRegisteredModelProvider(providerId) {
  const definition = getModelProviderDefinition(providerId);
  if (!definition) throw new Error("Model provider is not in the supported registry");
  return definition;
}

export const MODEL_PROVIDER_CATALOG = Object.freeze(
  DEFINITIONS.map((item) => Object.freeze({ ...item }))
);
