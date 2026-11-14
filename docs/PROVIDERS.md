# CloudPilot model provider registry

## Supported provider catalog

The runtime now has a canonical external-provider catalog in
`infra/cloudflare/src/model-provider-catalog.mjs`. It identifies provider
protocols, fixed API origins, credential binding names, and custom endpoint
policy for:

| Provider ID | Provider | Protocol |
|---|---|---|
| `openai` | OpenAI | OpenAI Chat Completions |
| `anthropic` | Anthropic | Anthropic Messages |
| `google-gemini` | Google Gemini | Gemini Generative Language |
| `openrouter` | OpenRouter | OpenAI Chat Completions |
| `nvidia-nim` | NVIDIA NIM | OpenAI Chat Completions |
| `custom-openai-compatible` | Owner-supplied compatible endpoint | OpenAI Chat Completions |

The exported `getRegisteredModelProviderCatalog()` function distinguishes
catalog entries from adapters that are actually implemented. A catalog entry
is not evidence that inference is available. At present, Anthropic is registered
as the production adapter and NVIDIA NIM is the development-only adapter.
OpenAI, Gemini, OpenRouter, and custom endpoints are catalog entries only;
their inference adapters and provider-specific usage accounting are not yet
implemented. The dashboard must display this distinction and must not offer
an unimplemented provider as ready.

## Security and activation policy

- Cloudflare is infrastructure only. Cloudflare Workers AI, Cloudflare-hosted
  models, and Cloudflare AI Gateway inference endpoints are prohibited.
- Provider catalog entries default to not production eligible. Registration
  does not enable a provider, change the selected model, or send an inference
  request.
- The production provider remains selected independently through
  `CLOUDPILOT_MODEL_PROVIDER`. Adding a catalog entry must not change it.
- Provider credentials are secret values, never catalog metadata. Existing
  Worker credentials remain in protected Worker secret bindings; never commit
  API keys, echo them in API responses, put them in D1 plaintext, or log them.
- Fixed provider endpoints are pinned in code. Custom endpoints must use HTTPS,
  may not include URL credentials/query/fragment, and reject localhost,
  private/link-local address literals, metadata hosts, and Cloudflare-hosted
  endpoints. Runtime DNS/IP enforcement is still required before a custom
  endpoint can be used for outbound requests.
- Every inference adapter must implement endpoint and response validation,
  authentication, bounded timeouts, request/token/spend accounting, ambiguous
  outcome handling, and an explicit production eligibility check. Do not
  silently retry or fail over to another provider.
- NVIDIA Developer Program preview access remains development-only and does
  not become production eligible merely because it appears in the catalog.

## Current implementation boundary

This change establishes the provider catalog and exposes adapter-registration
status for the control plane to consume. It does **not** yet implement the
provider-management dashboard, dynamic credential storage, model discovery,
credential verification, or inference adapters for OpenAI, Gemini, OpenRouter,
and custom endpoints. Do not paste API keys into the dashboard until a
server-side encrypted credential store and authenticated management API have
been implemented and tested. Keep using protected Worker secret bindings for
the currently implemented adapters.

## Acceptance

Run:

```bash
pnpm test
pnpm test:cloudflare-nim
```

The catalog tests verify the six provider families, Cloudflare rejection,
custom HTTPS endpoint validation, and the distinction between registered
adapters and catalog-only entries. These tests do not prove provider account
entitlements, billing terms, live API credentials, or production readiness.
