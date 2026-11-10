# NVIDIA NIM provider configuration

## API integration

CloudPilot uses NVIDIA's OpenAI-compatible hosted API:

- Base URL: `https://integrate.api.nvidia.com`
- Model catalog: `GET /v1/models`
- Chat inference: `POST /v1/chat/completions`
- Authentication: bearer API key
- Selected model: `mistralai/mistral-large-4-1t-a52b`

Official references:
- [NVIDIA NIM LLM API reference](https://docs.api.nvidia.com/nim/reference/llm-apis)
- [Mistral Large 4 model endpoint](https://build.nvidia.com/mistralai/mistral-large-4-1t-a52b)
- [NVIDIA NIM product FAQ and Developer Program access](https://docs.api.nvidia.com/nim/docs/product)

## Provider policy: NVIDIA only (current production adapter)

The quota ledger is provider-keyed so additional providers can receive independent usage accounting when separately integrated and configured. Removing CloudPilot's daily caps does not grant provider access or create a free entitlement. The current production inference adapter remains NVIDIA NIM only; other providers and models are not enabled by this change.

NVIDIA NIM is the only configured inference provider. No secondary provider, paid fallback, automatic provider switching, or cross-provider retry is permitted. The owner may decide on a secondary provider separately in the future.

A failed or ambiguous NIM request is not automatically retried because the provider may already have accepted it. The conservative quota reservation remains consumed. Tasks must remain queued or blocked for owner-visible recovery; do not silently submit the same request again.

## Zero-spend and entitlement gate

NVIDIA's model catalog currently marks the selected Mistral Large 4 endpoint as having a free endpoint. NVIDIA's Developer Program FAQ describes hosted NIM API access as free for prototyping. A model's free-endpoint label and possession of an API key do not prove that this account's entitlement, request quota, token quota, or production use is free.

Before a live staging inference test, independently verify the signed-in NVIDIA account's Developer Program membership, endpoint access, applicable usage limits, and any terms governing the intended workload. Production remains gated: prototype access must not be treated as production entitlement.

Configure only after verification:

- `NVIDIA_NIM_API_KEY`: Cloudflare Worker secret; never commit or log.
- `NVIDIA_NIM_MODEL`: exact model ID available to the account.
- `NVIDIA_NIM_FREE_TIER_VERIFIED_AT`: UTC ISO timestamp of the latest manual entitlement and quota review; expires after 30 days.
- `NVIDIA_NIM_BASE_URL`: optional HTTPS override; default is `https://integrate.api.nvidia.com`.
- `NVIDIA_NIM_TIMEOUT_MS`: request timeout from 1,000 to 30,000 ms.

The Cloudflare adapter no longer imposes an arbitrary daily request or token cap. D1 still tracks and reserves usage per provider for accounting, while NVIDIA account-level rate limits, model availability, and any free-tier limits remain authoritative. Per-request safeguards remain: 8,000-byte input limit and at most 1,000 output tokens. Usage is reserved in D1 before contacting NVIDIA and settled only when verifiable usage is returned. Failed, timed-out, ambiguous, or unmetered calls retain their reservation. Paid dispatch remains blocked by the INR 0 local cost gate; this does not guarantee that NVIDIA usage is free. Verify provider terms and account limits before relying on no-cost access.

## Telegram integration

The Cloudflare Worker receives Telegram updates through the secret-token-protected webhook, queues them, persists inbound events in D1, and sends replies through the Telegram Bot API. The owner-only `/nvidia_status` command reports whether the NIM secret, model, and verification marker are present without exposing the API key or sending an inference request.

Ordinary Telegram chat is sent to NIM only when `NVIDIA_NIM_EXECUTION_ENABLED=true` and the current entitlement marker passes validation. Otherwise the bot replies that inference is paused and sends no model request. Task creation, approval, and rejection remain separate from chat inference; approving a task does not bypass agent-execution or provider gates.

## Acceptance coverage

Run `node --test tests/provider-failover-acceptance.test.js` and `node --test infra/cloudflare/tests/nvidia-nim.test.mjs`.

The NVIDIA-only acceptance suite covers:
- A successful authenticated NIM completion and quota settlement.
- Missing entitlement marker blocking before network access.
- Daily quota exhaustion blocking before network access.
- NIM outage producing one request only, with no retry or secondary provider.
- Positive-cost requests rejected before quota reservation or network access.
- Fixed request, token, input, output, and timeout bounds.

These deterministic tests do not prove the account's live entitlement, the real API key's validity, Telegram webhook registration, live model output, D1 production connectivity, or production readiness. Verify those in isolated staging with the staging-specific credentials and D1 database. Keep production deployment gated until all live staging acceptance tests pass and production entitlement is independently approved.
