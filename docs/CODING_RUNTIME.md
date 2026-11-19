# Cloud coding runtime

CloudPilot now contains an isolated, resumable coding workspace implementation based on Cloudflare Containers and a SQLite-backed Durable Object. It is source code only until the explicit activation prerequisites below are completed.

## Execution model

Each approved task gets one named `CodingWorkspace` Durable Object. It owns one container workspace for the task and persists a filesystem snapshot after checkout, patch application, explicit checkpoints and accepted commits. D1 stores the task/owner/repository/branch metadata, snapshot timestamps, latest commit SHA and the short-lived push authorization record.

The existing D1-native agent dispatcher claims and executes the approved plan one step at a time. An `autonomous_session` step now runs a model-driven loop: inspect files, reason over returned source, list and read repository files, apply a bounded patch, and checkpoint the workspace. Each segment has a default 200-second budget (hard maximum 210 seconds); the queue automatically re-enqueues a yielded segment. Each coding step is capped at nine segments (about 30 minutes at the default budget), after which unfinished work moves to owner review. The coding job and step leases are extended for this bounded execution. A 30-minute container inactivity timeout preserves a warm workspace between calls; it is not a promise of a 30-minute uninterrupted model invocation or a 24-hour process. There is no always-running process.

## Workspace operations

The `coding_workspace` tool supports:

- `checkout`: shallow, single-branch checkout of the exact allowlisted repository's `main`.
- `list_files`, `status`, `read_file`, `diff`, `checkpoint`: inspect or persist workspace state. File listing and reads reject symbolic links and omit hidden/credential paths.
- `apply_patch`: apply a bounded unified text patch to safe relative paths; symbolic links, workflow files, secrets and Worker/container configuration are rejected.
- `commit_push`: perform the separately approved commit and push described below.

The autonomous loop exposes no general-purpose command execution. It edits source through bounded unified patches. Tests, checks, builds, linters, formatters, type checks and dependency installs are not part of this runtime. This prohibition applies to the coding worker; it does not change the repository's CI configuration.

## Repository and credential boundaries

- `CLOUDPILOT_CODING_ALLOWED_REPOSITORIES` must contain exact `owner/repository` values. The source configuration now allowlists only `KUNDURUHIMANEESHREDDY/shadow-hunter`; the production Worker has not yet received this configuration.
- The GitHub App must be installed on the exact repository. The Worker exchanges its private key for a short-lived installation token with `contents:write` on that one repository only.
- The container has no public Internet access. Its only HTTPS egress is the Worker-mediated `github.com` Git transport gateway. The installation token is injected by the gateway and is never placed in the container environment, filesystem, snapshot or D1.
- The gateway accepts only Git smart-HTTP endpoints for the configured repository. A push additionally requires an unexpired, consumed owner step approval and permits exactly one update to `refs/heads/main` whose new SHA matches the approved commit SHA. The permit is atomically consumed before forwarding the receive-pack request.
- Before a push can be approved, the agent must obtain the workspace diff and show it to the owner. The action includes the SHA-256 of that exact diff. The runtime recomputes it after staging, rejects changes made after approval, rejects binary changes and scans the diff and paths for credential-like content and protected paths.
- After a push, the runtime reads `refs/heads/main` from GitHub and accepts completion only when it resolves to the exact commit SHA.

## Activation gates

The production Wrangler configuration deliberately sets:

```toml
CLOUDPILOT_CODING_RUNTIME_ENABLED = "false"
CLOUDPILOT_CODING_ALLOWED_REPOSITORIES = "KUNDURUHIMANEESHREDDY/shadow-hunter"
CLOUDPILOT_CONTAINERS_ENTITLEMENT_CONFIRMED = "false"
```

Do not enable the runtime until all of these are confirmed:

1. The Cloudflare account has Containers access on a Workers Paid plan and the applicable billing has been explicitly reviewed; set `CLOUDPILOT_CONTAINERS_ENTITLEMENT_CONFIRMED=true` only after the live Containers API succeeds.
2. The production Worker is deployed with the Durable Object namespace, container image and migration `0026_coding_sessions.sql`.
3. The GitHub App ID, installation ID and private key are configured as Worker secrets/vars, and the App has `contents:write` access to the intended private repository only.
4. The exact Shadow Hunter repository identifier is confirmed and added to `CLOUDPILOT_CODING_ALLOWED_REPOSITORIES`.
5. Production model execution is enabled with a configured, production-eligible provider, and the CloudPilot agent-execution flag is explicitly enabled.
6. A controlled owner-approved checkout and read-only workspace operation succeeds before enabling code writes.
7. A separate explicit owner approval is required for every `commit_push` action.

No production deployment, container start, repository checkout, test run or live GitHub App token exchange has been performed as part of the source implementation. Runtime compatibility, private Git transport, snapshots, billing and push behavior remain unverified until the gates above are completed.

## Production activation checkpoint — 18 November 2026

The repository source now includes the resumable coding workspace and a separate `coding_runtime` gate report in `GET /ready`. The source configuration allowlists only `KUNDURUHIMANEESHREDDY/shadow-hunter`, while `CLOUDPILOT_CODING_RUNTIME_ENABLED` remains `false`.

A read-only inspection of the production Cloudflare resources found:

- The deployed `cloudpilot-edge` Worker is on an earlier release and does not expose the `CODING_WORKSPACES` Durable Object binding or deployed container configuration.
- Cloudflare Containers API access returned an authorization response stating that Containers deployment requires the Workers Paid plan. The explicit `containers_entitlement_confirmed` readiness gate therefore remains false.
- Production D1 is at migration `0025_control_plane_telegram_sessions.sql`. Migration `0026_coding_sessions.sql` has not been applied, and the `coding_sessions` table is absent.
- The Worker settings list GitHub App secret bindings, but the exact installation access to Shadow Hunter has not been validated with a live repository checkout.
- Production selects Anthropic, but the Worker secret metadata does not contain an `ANTHROPIC_API_KEY` binding. No production inference call was made.
- The production readiness URL could not be queried from the connector execution environment, which returned an access-policy 403. This is not evidence that the Worker is unhealthy.

The new readiness response reports individual gates for the runtime switch, exact repository allowlist, D1 schema, Durable Object binding, Queue binding, GitHub App credential presence, provider eligibility, planning, agent execution and owner runtime. It never returns secret values. Its `operational` and `acceptance_verified` fields remain false until the controlled checkout/read-only acceptance is completed.

**No production deployment, D1 migration, secret write, container startup, repository checkout or Shadow Hunter commit was performed.** The next production steps require a working production-eligible provider credential and review of Cloudflare Containers plan/billing, followed by a gated deployment and owner-approved checkout. Do not enable the coding runtime merely because the source files are present.

## Operational notes

- Durable workspace identity is task-scoped. Never reuse a task ID for a different repository or owner.
- A workspace can publish multiple reviewed commits during its lifetime. Each commit requires a fresh approval tied to its diff hash.
- A failed or ambiguous push is not blindly replayed. The runtime checks the remote SHA; otherwise it leaves the action unresolved for owner review.
- The implementation intentionally protects `.github/workflows/`, Cloudflare Worker configuration and credential-bearing paths from this direct coding push path.
- Container filesystem snapshots are a public-beta Cloudflare feature and should be treated as a runtime dependency until validated on the target account.

## Cloudflare references

- [Durable Object Container API](https://developers.cloudflare.com/containers/api/durable-object-container/)
- [Outbound traffic interception and credential isolation](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
- [Container Wrangler configuration](https://developers.cloudflare.com/containers/configuration/wrangler/)
- [Container filesystem snapshots](https://developers.cloudflare.com/changelog/post/2026-09-30-snapshots/)
