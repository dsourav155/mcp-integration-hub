# Security policy

## Reporting a vulnerability

Please report privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Don't open a public issue for a security problem.

Include what you found, how to reproduce it and what it could reach. You'll get an answer within a week. This is a one-person portfolio project, so there is no bounty, but valid reports are fixed and credited if you'd like.

Please test only against your own local copy (`make setup && make db-up && make start`). Don't run scans, load or fuzzing against the deployed demo, and never try to read data that isn't yours.

## Supported versions

Only the latest release (and `main`) gets fixes.

## Threat model

What the hub protects, what it defends against, and how.

| Asset                                 | Protection                                                                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider tokens (GitHub, Google)      | AES-256-GCM at rest; the source id is authenticated data, so a ciphertext can't be moved to another source; keys rotate without downtime. Never logged, never returned by the API. |
| API keys                              | Shown once; stored as a SHA-256 hash with a lookup prefix; revocable at once; scoped (`read`, `sync`, `admin`).                                                                    |
| Each workspace's data                 | Every query is workspace-scoped by the repository layer; another workspace's id answers exactly like an unknown one.                                                               |
| The audit trail                       | Append-only: a database trigger rejects updates and deletes.                                                                                                                       |
| Secrets in the repository and history | gitleaks in a pre-commit hook and over the full history in CI; `.env` files are ignored; production secrets live only in the hosting dashboard.                                    |

| Threat                                              | Defence                                                                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forged or replayed webhooks                         | HMAC-SHA256 checked in constant time before anything is stored; deliveries stored once by id; test deliveries also sign a timestamp and expire after five minutes; bodies over 1 MB refused.                                   |
| Server-side request forgery through crawled URLs    | Fixed allow-list; every resolved address must be public; the socket connects to the address that was checked; every redirect is re-checked.                                                                                    |
| Malicious XML                                       | Parsed without entity expansion.                                                                                                                                                                                               |
| OAuth login CSRF and code interception              | Single-use `state` and PKCE (S256); the verifier is stored encrypted.                                                                                                                                                          |
| Prompt injection through synced content             | Synced issues, events and pages are other people's text. Every MCP tool result is wrapped as untrusted data with a notice and capped at 16 KB; the only tool that changes anything needs the `sync` scope and is rate-limited. |
| SQL injection                                       | Parameterised queries only; no SQL text is accepted from callers.                                                                                                                                                              |
| Cross-origin use of the MCP endpoint from a browser | `Origin` is checked against an allow-list.                                                                                                                                                                                     |
| Abuse and resource exhaustion                       | 120 requests a minute per key; request and response size caps; outbound timeouts; a one-second limit on readiness checks.                                                                                                      |
| Supply chain                                        | Dependencies pinned exactly, lockfile frozen in CI, `pnpm audit` and `govulncheck` in CI; base images pinned by digest; GitHub Actions pinned by commit SHA with read-only permissions.                                        |
| A compromised container                             | Images run as non-root with read-only application files; the intake is a static binary in a distroless image.                                                                                                                  |

Out of scope: denial of service against the free hosting tier, and anything needing control of the owner's GitHub or Google account.

## If a secret leaks

The steps for each kind of secret (revoke first, then replace and verify) are in [docs/runbook.md](docs/runbook.md#leaked-key-or-token).
