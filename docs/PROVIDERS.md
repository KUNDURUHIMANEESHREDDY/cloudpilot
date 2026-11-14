# NVIDIA NIM provider configuration

## Pinned provider

CloudPilot currently uses one inference provider and one model:

- Provider: NVIDIA NIM hosted API
- Base URL: `https://integrate.api.nvidia.com`
- Model: `stepfun-ai/step-5-preview`
- Model discovery: `GET /v1/models`
- Chat inference: `POST /v1/chat/completions`
- Authentication: bearer API key

The model and endpoint remain explicitly allowlisted. No automatic model or provider failover is enabled; if the selected endpoint is unavailable or rate-limited, inference pauses rather than silently switching providers.

Official references:
- [NVIDIA NIM LLM API reference](https://docs.api.nvidia.com/nim/reference/llm-apis)
- [NVIDIA NIM product FAQ and Developer Program access](https://docs.api.nvidia.com/nim/docs/product)
- [Step-5 Preview model page](https://build.nvidia.com/stepfun-ai/step-5-preview)

## Personal-use and entitlement policy

CloudPilot is a private, personal project operated by one owner. API spending is allowed: CloudPilot must not require a zero-cost endpoint, reject positive-cost estimates, or enforce an INR 0 ceiling.

The Developer Program preview endpoint remains subject to NVIDIA's trial terms and is restricted to the uses those terms permit. This code keeps preview access separate from production entitlement: the hosted preview endpoint is blocked when `CLOUDPILOT_ENV=production`. A paid API key does not, by itself, change the endpoint's licensing status; use a separately licensed production entitlement if the deployment is classified as production under NVIDIA's terms.

Required values for private development inference:

- `NVIDIA_NIM_API_KEY`: secret only; never commit or log.
- `NVIDIA_NIM_MODEL`: currently `stepfun-ai/step-5-preview`.
- `NVIDIA_NIM_ACCESS_VERIFIED_AT`: recent UTC ISO timestamp recording the owner's review of account access and applicable API terms.
- `NVIDIA_NIM_MAX_REQUESTS_PER_DAY`: configurable local operational request cap.
- `NVIDIA_NIM_MAX_TOKENS_PER_DAY`: configurable local operational token cap.
- `NVIDIA_NIM_FALLBACK_MODELS`: must remain empty.
- `NVIDIA_NIM_BASE_URL`: if set, must resolve exactly to `https://integrate.api.nvidia.com`.

The request/token caps are CloudPilot operational guardrails, not monetary limits or representations of NVIDIA's quota. Provider billing is controlled by the NVIDIA account and its applicable plan/terms. Review usage and charges in NVIDIA's account dashboard. Readiness/status checks do not send inference requests.

## Retry and usage safety

- A bounded retry is permitted only for an explicit HTTP 429 rejection, using the same model and endpoint.
- Network failures, timeouts, HTTP 5xx, malformed responses, missing usage, and ambiguous outcomes are not replayed.
- No automatic model or provider fallback is enabled.
- Daily request/token reservations are applied before inference; ambiguous outcomes retain their reservation.
- Positive-cost usage is allowed; no INR 0 ceiling is enforced by CloudPilot.

## Production readiness

The production Worker may report API/D1 intake as ready while autonomy remains blocked. Production inference and agent execution remain disabled until an applicable production entitlement, explicit planning/execution flags, the owner runtime switch, and a successful end-to-end acceptance are independently verified. NVIDIA Developer Program preview access must not be treated as production entitlement.

## Telegram integration

The Cloudflare Worker receives Telegram updates through the secret-token-protected webhook, queues them, persists inbound events in D1, and sends replies through the Telegram Bot API. Owner status commands report secret presence and readiness without exposing secret values or sending inference.

Task creation, task approval, per-step approval, and agent execution remain separate control-plane gates.

## Acceptance coverage

Run:

```bash
pnpm test
pnpm test:cloudflare-nim
```

Coverage includes Step-5 model pinning, endpoint pinning, rejection of unapproved provider configuration, usage quota enforcement, production entitlement blocking, owner runtime control, and evidence-gated orchestration. Passing tests do not prove the NVIDIA account's production entitlement or billing terms.

## D1 registry

The Cloudflare edge adapter uses a dedicated `nvidia_provider_registry` table, not the older generic `model_providers` table. Migration `0019_nvidia_provider_registry.sql` creates one non-secret Step-5 record with the fixed NVIDIA endpoint, `NVIDIA_NIM_API_KEY` binding name, development-only scope, and conservative daily usage caps. Migration `0020_remove_zero_cost_constraints.sql` removes the legacy zero-cost database columns and constraints. The registry starts disabled and unverified; production eligibility remains false for Developer Program preview access. The API key is never copied to D1. See [the development inference runbook](../infra/cloudflare/DEVELOPMENT-INFERENCE.md) for local-only verification steps.
