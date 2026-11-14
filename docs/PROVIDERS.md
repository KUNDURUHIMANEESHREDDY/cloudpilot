# CloudPilot model provider registry

## Supported provider adapters

The canonical catalog is in `infra/cloudflare/src/model-provider-catalog.mjs`.
Production adapters are registered centrally in `model-provider.mjs`.

| Provider | Adapter | API protocol | Production activation |
|---|---|---|---|
| Anthropic | Implemented | Messages API | Explicit commercial terms/billing attestation; existing adapter budgets |
| OpenAI | Implemented | Chat Completions | Explicit attestation, model, pricing, daily/monthly budget |
| Google Gemini | Implemented | Generative Language | Explicit attestation, model, pricing, daily/monthly budget |
| OpenRouter | Implemented | OpenAI-compatible Chat Completions | Explicit attestation, model, pricing, daily/monthly budget |
| NVIDIA NIM | Existing development adapter | OpenAI-compatible Chat Completions | Developer preview remains development-only; no production entitlement |
| Custom OpenAI-compatible | Implemented | Chat Completions | HTTPS endpoint, exact hostname allowlist, explicit attestation and budgets |

A registered adapter is not necessarily configured, enabled, or production eligible.
The selected production provider remains independently controlled by
`CLOUDPILOT_MODEL_PROVIDER` and `CLOUDPILOT_MODEL_ID`. Adding an adapter does
not change either setting, enable inference, or send a model request.

## Provider configuration

Provider API keys must be configured as Cloudflare Worker secret bindings. Never
put them in Wrangler `[vars]`, source control, D1 plaintext, logs, Telegram
messages, browser storage, or API responses.

| Provider | Worker secret | Model variable |
|---|---|---|
| OpenAI | `OPENAI_API_KEY` | `OPENAI_MODEL_ID` |
| Gemini | `GOOGLE_GEMINI_API_KEY` | `GOOGLE_GEMINI_MODEL_ID` |
| OpenRouter | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL_ID` |
| Custom | `CUSTOM_OPENAI_COMPATIBLE_API_KEY` | `CUSTOM_OPENAI_COMPATIBLE_MODEL_ID` |

Each production adapter also requires:
- `CLOUDPILOT_MODEL_PROVIDER` to select that provider.
- `CLOUDPILOT_MODEL_ID` to exactly match the provider-specific model ID.
- `{PREFIX}_INPUT_MICRO_USD_PER_TOKEN` and
  `{PREFIX}_OUTPUT_MICRO_USD_PER_TOKEN`, set from the selected model's current
  published pricing. Values are integer micro-USD per token.
- Optional bounded controls: `MAX_REQUESTS_PER_DAY`,
  `MAX_TOKENS_PER_DAY`, `MAX_INPUT_BYTES`, `MAX_OUTPUT_TOKENS`,
  `MAX_MONTHLY_COST_CENTS`, `MAX_REQUESTS_PER_MONTH`, and `TIMEOUT_MS`
  under the provider prefix. Conservative defaults are applied where omitted.
- A provider-specific terms/billing attestation:
  `{PROVIDER}_BILLING_AND_TERMS_ATTESTED={PROVIDER}_COMMERCIAL_PRODUCTION_CONFIRMED_V1`.
  This is an owner attestation, not an automatic provider entitlement check.

Prefixes are `OPENAI`, `GOOGLE_GEMINI`, `OPENROUTER`, and
`CUSTOM_OPENAI_COMPATIBLE`. The production Anthropic adapter retains its
existing `ANTHROPIC_BILLING_AND_TERMS_ATTESTED` attestation and budget settings.

For custom endpoints, set `CUSTOM_OPENAI_COMPATIBLE_BASE_URL` and
`CUSTOM_OPENAI_COMPATIBLE_ALLOWED_HOSTS`. The endpoint must use HTTPS and the
hostname must exactly match one comma-separated allowlist entry. IP literals,
localhost, private/link-local addresses, metadata hosts, and Cloudflare-hosted
endpoints are rejected. The endpoint is not usable until this explicit
owner-managed allowlist is configured. Avoid redirecting endpoints.

## Runtime safety

- Cloudflare is infrastructure only. Workers AI, Cloudflare-hosted models, and
  Cloudflare AI Gateway inference endpoints are prohibited.
- OpenAI-compatible providers use pinned API origins; custom origins require an
  explicit hostname allowlist.
- Gemini uses the native `generateContent` API and `x-goog-api-key` header;
  API keys are not placed in query strings.
- Each adapter reserves daily token/request quota and monthly spend/request
  budget before dispatch, validates the returned model/text/usage, then settles
  the reservation from reported usage.
- Pricing must be explicitly configured for the chosen model. No guessed model
  pricing or automatic failover is used.
- Network ambiguity, invalid responses, provider errors, and quota settlement
  failures retain conservative reservations. No automatic retry is attempted.
- NVIDIA Developer Program preview access remains development-only.
- Production planning, execution, owner approval, and runtime gates remain
  independent and unchanged.

## Dashboard and credential-management API

The Control Centre has a Providers tab. It reads the CloudPilot Edge `/ready`
status through the authenticated control-plane API and displays the provider
catalog, selected provider, adapter registration, eligibility, and whether each
Worker secret binding is present. Secret values are never read back.

The control-plane server exposes:
- `GET /v1/providers` — selected provider and live adapter readiness.
- `GET /v1/providers/credentials` — configured/not-configured status for fixed
  provider secret bindings; never returns secret values.
- `PUT /v1/providers/:provider/credential` — writes a provider key directly to
  the fixed `cloudpilot-edge` Worker secret binding.

Credential writes require both the normal control-plane bearer token and the
separate `x-cloudpilot-approval-token` header. Configure
`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_WORKER_SECRETS_API_TOKEN` only in the
control-plane server environment. The Cloudflare token needs the
`Workers Scripts Write` permission for the account and is never sent to the
browser. The target Worker name and allowed secret-binding names are fixed in
code; callers cannot choose another script or binding.

The key is forwarded in memory directly to the Cloudflare Workers Secrets API.
It is not persisted in D1/Postgres, returned in responses, or included in audit
logs. The API records only provider ID, binding name, actor, and whether an
inference request was started (always false). Each successful write creates a
new Worker version. It does not change `CLOUDPILOT_MODEL_PROVIDER`, select a
model, enable the runtime, or send inference. A key alone is insufficient:
model match, explicit terms/billing attestation, pricing, quotas, and runtime
gates must all pass.

The dashboard shows the secret status and the authenticated write API route.
The control-plane server must be configured with the Cloudflare API token before
writes can be made. Never put that token in browser storage or Worker
`[vars]`.

The Telegram `/provider` command reports adapter registration and provider
eligibility without sending inference. It does not change the selected provider.

## Acceptance

Run:

```bash
pnpm test
pnpm test:cloudflare-nim
```

The external adapter tests use mocked provider responses and D1 budget-ledger
fixtures. They verify protocol payloads, authentication header placement,
model/usage validation, budget reservation, endpoint allowlisting, attestation
gates, and no-retry behavior. They do not prove real account entitlements,
current pricing, live API credentials, or production readiness.
