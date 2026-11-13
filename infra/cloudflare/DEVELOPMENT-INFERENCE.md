# Local NVIDIA NIM development

This workflow uses the NVIDIA hosted Developer Program endpoint for private development/testing only. It does not deploy to Cloudflare, change the production Worker, or enable autonomous agent execution.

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
- whether that model is available at no cost for this account;
- current request, token, and rate limits;
- whether usage beyond the included allowance can incur charges.

The adapter currently allowlists only `stepfun-ai/step-5-preview`. Do not change the model allowlist until the exact account-visible model and its terms are checked.

Only after personally confirming the no-cost terms, set `NVIDIA_NIM_FREE_TIER_VERIFIED_AT` to the current UTC timestamp in ISO 8601 format. This is an operator attestation, not an automated NVIDIA billing verification.

## 3. Internal safety limits

CloudPilot enforces local daily caps independently of NVIDIA:
- 10 requests/day by default;
- 20,000 reserved tokens/day by default;
- 1,000 requests/day and 1,000,000 tokens/day are hard configuration ceilings.

These are conservative CloudPilot guardrails, not representations of NVIDIA's quota. Lower them to stay within the limits displayed by your NVIDIA account. Same-day persisted quota limits can tighten but cannot silently increase.

## 4. Run local tests

```powershell
pnpm test:cloudflare-nim
```

Start the local Worker (no remote deploy):

```powershell
npx wrangler dev --local --config infra/cloudflare/wrangler.local.toml
```

Local D1 migrations are applied to the local database. Production D1 and production queues are not referenced by this config.

## 5. Enable inference only after verification

Keep these flags false until the key, model, no-cost terms, and quotas are checked:
- `NVIDIA_NIM_EXECUTION_ENABLED`
- `NVIDIA_NIM_PLANNING_ENABLED`
- `CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED`

For a controlled model-planning test, enable only the planning flags in the local `.dev.vars` and keep `CLOUDPILOT_AGENT_EXECUTION_ENABLED=false`. Keep task execution disabled; model output is a proposal requiring owner review. The owner runtime-control row must also be enabled in the local D1 database for the NIM adapter to dispatch a request.

## Production boundary

The production Worker remains `CLOUDPILOT_ENV=production`, with model planning and agent execution disabled. The adapter rejects NVIDIA Developer Program preview inference whenever it detects production. Do not deploy local settings or copy the development attestation into production.
