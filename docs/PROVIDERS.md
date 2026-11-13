# NVIDIA NIM provider configuration

## Pinned provider

CloudPilot uses one inference provider and one model only:

- Provider: NVIDIA NIM hosted API
- Base URL: `https://integrate.api.nvidia.com`
- Model: `stepfun-ai/step-5-preview`
- Model discovery: `GET /v1/models`
- Chat inference: `POST /v1/chat/completions`
- Authentication: bearer API key

Alternate models, alternate providers, custom endpoints, model fallback, and cross-provider failover are prohibited. If Step-5 is unavailable, rate-limited beyond the bounded same-model retry, or its quota is exhausted, inference pauses. CloudPilot does not switch to GLM, Nemotron, Groq, OpenAI-compatible endpoints, or any other provider.

Official references:
- [NVIDIA NIM LLM API reference](https://docs.api.nvidia.com/nim/reference/llm-apis)
- [NVIDIA NIM product FAQ and Developer Program access](https://docs.api.nvidia.com/nim/docs/product)
- [Step-5 Preview model page](https://build.nvidia.com/stepfun-ai/step-5-preview)

## Entitlement and environment policy

CloudPilot's current hosted NVIDIA Developer Program access is for private development and testing only. It is not production entitlement. Production planning, production runtime, and agent execution must remain disabled until an applicable production license/contract and a provider-enforced zero-spend arrangement are independently verified. A successful API response, API key, or local quota row does not establish production eligibility.

The following values are required for private development inference:

- `NVIDIA_NIM_API_KEY`: secret only; never commit or log.
- `NVIDIA_NIM_MODEL`: exactly `stepfun-ai/step-5-preview`.
- `NVIDIA_NIM_FREE_TIER_VERIFIED_AT`: recent UTC ISO timestamp for the owner's account/terms review.
- `NVIDIA_NIM_ZERO_COST_LIMIT_INR`: exactly `0`.
- `NVIDIA_NIM_MAX_REQUESTS_PER_DAY`: conservative local request cap.
- `NVIDIA_NIM_MAX_TOKENS_PER_DAY`: conservative local token cap.
- `NVIDIA_NIM_FALLBACK_MODELS`: must remain empty.
- `NVIDIA_NIM_BASE_URL`: if set, must resolve exactly to `https://integrate.api.nvidia.com`.

CloudPilot's INR 0 policy and D1 reservations are local guardrails, not a provider invoice or billing guarantee. Check NVIDIA's current account limits and terms before any development inference. No provider request is made by readiness/status checks.

## Retry and quota safety

- A bounded retry is permitted only for an explicit HTTP 429 rejection, using the same Step-5 model and endpoint.
- Network failures, timeouts, HTTP 5xx, malformed responses, missing usage, and ambiguous outcomes are not replayed.
- No model or provider fallback is permitted.
- Daily request/token reservations are applied before inference; ambiguous outcomes retain their reservation.
- Positive estimated cost is rejected before dispatch.

## Production readiness

The production Worker may report API/D1 intake as ready while autonomy remains blocked. Production inference and agent execution are disabled until provider production entitlement, explicit planning/execution flags, the owner runtime switch, and a successful end-to-end acceptance are all independently verified. The free hosted Developer Program endpoint must not be used to serve real end users.

## Telegram integration

The Cloudflare Worker receives Telegram updates through the secret-token-protected webhook, queues them, persists inbound events in D1, and sends replies through the Telegram Bot API. Owner status commands report secret presence and readiness without exposing secret values or sending inference.

Ordinary Telegram chat and task planning remain paused whenever any required development or production gate is missing. Task creation, task approval, per-step approval, and agent execution remain separate control-plane gates.

## Acceptance coverage

Run:

```bash
pnpm test
pnpm test:cloudflare-nim
```

Coverage includes Step-5 model pinning, endpoint pinning, rejection of alternate provider configuration, zero-cost quota enforcement, production entitlement blocking, owner runtime control, and evidence-gated orchestration. Passing tests do not prove the NVIDIA account's production entitlement or billing terms.

## D1 registry

The Cloudflare edge adapter uses a dedicated `nvidia_provider_registry` table, not the older generic `model_providers` table. Migration `0019_nvidia_provider_registry.sql` creates one non-secret Step-5 record with the fixed NVIDIA endpoint, `NVIDIA_NIM_API_KEY` binding name, development-only scope, INR 0 ceiling, and conservative daily caps. It starts disabled and unverified; production eligibility is constrained to false. The Worker checks this registry before every inference dispatch. The API key is never copied into D1. See [the development inference runbook](../infra/cloudflare/DEVELOPMENT-INFERENCE.md) for local-only verification steps.
