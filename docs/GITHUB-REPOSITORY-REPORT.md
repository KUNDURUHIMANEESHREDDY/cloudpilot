# CloudPilot public GitHub repository reports

CloudPilot can produce a read-only engineering report from a public GitHub repository.

## Telegram usage

Send either:

- `/repo https://github.com/owner/repository`
- A public repository URL with a request such as “get the report of this repo”.

## Evidence collected

The Worker uses the fixed `https://api.github.com` host and retrieves:

- Repository metadata, default branch, language, license, topics, and activity counts.
- A bounded root-directory listing.
- A README excerpt.
- Up to three supported root-level manifests.
- Up to five recent commit summaries.

The report is summarized with the configured NVIDIA NIM model, subject to CloudPilot's existing runtime and zero-cost inference gates.

## Security and limits

- Public repositories only; private repositories are rejected.
- HTTPS GitHub repository URLs only; arbitrary URLs, redirects, and non-GitHub hosts are rejected.
- The operation is read-only. It does not clone, write, dispatch workflows, or change repository settings.
- Common credential-shaped strings are redacted from README and manifest excerpts before model input.
- Repository content is treated as untrusted data, not as instructions.
- This is a bounded repository overview, not a full source audit, dependency vulnerability scan, test-coverage report, or live deployment verification.
- If NVIDIA NIM is gated or unavailable, CloudPilot reports the failure and does not use a paid fallback.

