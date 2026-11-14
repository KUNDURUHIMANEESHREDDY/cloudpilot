# Local NVIDIA NIM development

This workflow uses the NVIDIA hosted Developer Program endpoint for private development/testing only. It does not deploy to Cloudflare or change the production Worker. Local agent execution is enabled by configuration, but every task remains owner-approval gated and side-effecting steps require separate approval.

## 1. Create local-only configuration

From the repository root in PowerShell:

```powershell
Copy-Item infra/cloudflare/.dev.vars.example infra/cloudflare/.dev.vars
```

Edit `infra/cloudflare/.dev.vars` locally. Set `NVIDIA_NIM_API_KEY` to the key created at [build.nvidia.com](https://build.nvidia.com/). Do not commit this file or share the key in chat.

The local config is `wrangler.local.toml`. It uses a local D1 database ID and local queue names. Run it only with `wrangler dev --local`; never use it with `wrangler deploy`.

## 2. Verify NVIDIA account terms before enabling requests

In the NVIDIA API catalog/account, verify:
- the exact model ID currently available to this API key;
- whether the account has trial or paid access and the applicable billing terms;
- current request, token, and rate limits;
- the account's applicable usage limits, rates, and billing behavior.

The adapter currently allowlists only `stepfun-ai/step-5-preview`. Do not change the model allowlist until the exact account-visible model and its terms are checked.

Only after personally reviewing account access and applicable API terms, set `NVIDIA_NIM_ACCESS_VERIFIED_AT` to the current UTC timestamp in ISO 8601 format. This is an operator attestation, not an automated NVIDIA billing verification.

## 3. Internal safety limits

CloudPilot enforces local daily caps independently of NVIDIA:
- 10 requests/day by default;
- 20,000 reserved tokens/day by default;
- 1,000 requests/day and 1,000,000 tokens/day are hard configuration ceilings.
- Each completion is capped at 4,096 output tokens; the planning request uses the Step 5 model-card example budget.

These are conservative CloudPilot guardrails, not representations of NVIDIA's quota. Lower them to stay within the limits displayed by your NVIDIA account. Same-day persisted quota limits can tighten but cannot silently increase.

## 4. D1 provider registry

Migration `0019_nvidia_provider_registry.sql` creates a dedicated, non-secret registry for the Cloudflare edge adapter. It records only the fixed Step-5 endpoint/model, the `NVIDIA_NIM_API_KEY` secret-binding name, development-only scope, monetary ceiling, and conservative daily limits. The key itself is never copied into D1. The registry entry is created disabled and unverified.

After personally checking the current NVIDIA account terms and limits in step 2, and only in the local D1 database, enable the registry entry:

```powershell
npx wrangler d1 execute cloudpilot-local --local --config infra/cloudflare/wrangler.local.toml --command "UPDATE nvidia_provider_registry SET enabled=1, entitlement_status='developer_preview_verified', updated_at=datetime('now') WHERE id='nvidia-nim-step-5-preview' AND allowed_environment='development' AND production_eligible=0;"
```

The adapter requires both this local registry attestation and the fresh `NVIDIA_NIM_ACCESS_VERIFIED_AT` value before inference. The production D1 database is currently on migration 0018 and does not yet contain this registry table. Migration 0019 is applied only when the protected release workflow is authorized; if applied to production, it creates the same disabled, unverified, development-only row with `production_eligible=0`. Do not enable that row or copy the local attestation into production.

The older `model_providers` table is a generic encrypted-key registry and is not used by the Cloudflare D1-native NIM adapter. Do not insert a plaintext key or a fake encrypted-key placeholder there.

## 5. Run local tests

```powershell
pnpm test:cloudflare-nim
```

Start the local Worker (no remote deploy):

```powershell
npx wrangler dev --local --config infra/cloudflare/wrangler.local.toml
```

Local D1 migrations are applied to the local database. Production D1 and production queues are not referenced by this config.

## 6. Local planning activation after account verification

On 2026-11-13 the account owner confirmed that the signed-in NVIDIA account currently has free access to the approved `stepfun-ai/step-5-preview` endpoint and re-checked that status. CloudPilot records this as an owner attestation in the ignored local `.dev.vars` file; it is not an automated NVIDIA account/billing API check.

The local verification timestamp is `2026-11-13T19:01:44-08:00`. The local Wrangler configuration now enables `NVIDIA_NIM_PLANNING_ENABLED`, `CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED`, `NVIDIA_NIM_EXECUTION_ENABLED`, and `CLOUDPILOT_AGENT_EXECUTION_ENABLED`. The local-only D1 provider registry and synthetic owner runtime-control row are enabled for the private development runtime. Local daily caps remain 10 requests and 20,000 reserved tokens with a application-level cost ceiling removed; these CloudPilot limits are separate from NVIDIA's account-enforced limits.

The NVIDIA API key is now present only in the ignored local `infra/cloudflare/.dev.vars` file; its value is never written to source, D1, logs, or this document. Wrangler was restarted after the key was added. The adapter still refuses inference without the secret, a fresh attestation, the local registry row, the owner runtime switch, and the exact Step 5 model allowlist.

Owner approval is required for each task, with separate hash-bound owner approval for side-effecting steps. The synthetic local owner ID is only for this isolated local D1 profile; it is not a Telegram account identifier.

A local end-to-end planning acceptance probe returned a model-proposed Step 5 plan with three steps and verified 2,136 tokens used in local D1. The generated test task remained pending owner approval and was removed after validation; no tool or agent execution occurred. The Cloudflare test suite passes 134/134.

The NVIDIA Developer Program trial remains development/testing only. It must not be used in production. Production Worker flags, production D1, and production queues remain unchanged and disabled.

## Production boundary

The production Worker remains `CLOUDPILOT_ENV=production`, with model planning and agent execution disabled. The adapter rejects NVIDIA Developer Program preview inference whenever it detects production. Do not deploy local settings or copy the development attestation into production.
