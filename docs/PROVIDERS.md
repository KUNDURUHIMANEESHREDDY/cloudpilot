# NVIDIA NIM provider configuration

## API integration

CloudPilot uses NVIDIA's OpenAI-compatible chat completion endpoint:

- Hosted API base URL: `https://integrate.api.nvidia.com`
- Model discovery: `GET /v1/models`
- Chat inference: `POST /v1/chat/completions`
- Authentication: bearer API key

Official references:
- [NVIDIA NIM LLM API reference](https://docs.api.nvidia.com/nim/reference/llm-apis)
- [NVIDIA NIM self-hosted API reference](https://docs.nvidia.com/nim/large-language-models/latest/reference/api-reference.html)
- [NVIDIA NIM product FAQ and Developer Program access](https://docs.api.nvidia.com/nim/docs/product)

## Zero-spend gate

NVIDIA describes Developer Program access to hosted NIM endpoints for prototyping within documented free limits. Usage beyond applicable free limits follows standard pricing. A working API key does **not** prove that every model, request, or usage level is free.

Before enabling the provider, the owner must verify in the NVIDIA account/API catalog that the selected endpoint and model are marked free for the account and record the applicable request/token quotas. Configure:

- `NVIDIA_NIM_API_KEY`: secret; never commit.
- `NVIDIA_NIM_MODEL`: exact model ID returned by `GET /v1/models` for the selected endpoint.
- `NVIDIA_NIM_FREE_TIER_VERIFIED_AT`: UTC ISO timestamp when the free terms and quotas were checked; configuration expires after 30 days.
- `NVIDIA_NIM_MONTHLY_REQUEST_CAP`: account's verified no-cost monthly request cap.
- `NVIDIA_NIM_MONTHLY_TOKEN_CAP`: account's verified no-cost monthly token cap.
- `NVIDIA_NIM_BASE_URL`: optional override; hosted API default is `https://integrate.api.nvidia.com`.

The persistent PostgreSQL quota guard reserves a conservative request/token budget before inference. Failed requests still consume the local reservation to avoid accidental overrun. Once configured caps are reached, CloudPilot refuses inference and pauses work. It does not switch to a paid endpoint.

The application does not currently have the user's NIM credentials or verified account quota. Therefore live inference has **not** been activated or tested. The model ID is discovered and checked against the configured endpoint rather than hardcoded from a previous design note.

## Failover

The provider router tries only adapters explicitly marked as authorized no-cost providers. No paid fallback is permitted. It includes per-provider circuit breakers: repeated failures open a circuit, a cooldown prevents repeated calls to an unavailable provider, and one half-open probe tests recovery. Success/failure status and latency are persisted to PostgreSQL for operations review; raw provider error text is not stored. If another verified no-cost adapter is configured, the router can fail over to it while a provider is open. An optional generic OpenAI-compatible secondary adapter is now available. Configure all `SECONDARY_PROVIDER_*` fields together; its base URL must end in `/v1`, model availability is checked against `/models`, and the owner must re-verify the provider's no-cost terms within the last 30 days. Separate monthly request/token caps are enforced in PostgreSQL. Leave every secondary field empty unless the account's free tier and billing settings have been independently verified. The adapter is not enabled by default and the owner remains responsible for confirming the provider will not bill beyond the configured free quota.


## Automated failover acceptance coverage

The repository-level acceptance suite is `tests/provider-failover-acceptance.test.js`. It exercises the provider router without external credentials or billable inference:

- NIM failure followed by success from a separately authorized no-cost secondary provider.
- Exclusion of a provider that is not explicitly authorized as no-cost.
- Rejection of positive-cost requests before any provider is called.
- Circuit opening after the configured failure threshold, cooldown behavior, and half-open recovery.
- Health-store write failure without taking down an otherwise successful inference request.
- Sanitized health events that do not persist raw provider exception text.

These deterministic tests validate routing and resilience logic; they do **not** prove NVIDIA account entitlement, a live model response, secondary-provider free-tier eligibility, or production database connectivity. Those require the account-specific secrets and quota attestations above, followed by live staging acceptance tests. Keep both execution flags and production deployment gates disabled until those checks pass.
