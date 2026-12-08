# Design notes

The decisions that shape the hub, what each one buys and what it costs. The theme throughout: the outside world misbehaves (slow, rate-limited, down mid-sync, sending the same event twice), and the hub has to stay correct anyway.

## One process, roles chosen at start

The hub is one Node process that runs any of three roles (`HUB_ROLES=api,worker,mcp`). The webhook intake is a separate Go binary. Both talk only to Postgres.

- **Why:** the free hosting tier has no background workers, so the worker runs in the same process as the API. Splitting by role is still possible (`HUB_ROLES=worker` on another instance) without code changes; the runbook uses `HUB_ROLES=api,mcp` to stop syncing without taking the API down.
- **Cost:** on the free tier the worker sleeps when the service does (after 15 minutes without traffic). Scheduled syncs resume on the next wake.

## Postgres is the only moving part

Items, the job queue (pg-boss), the webhook inbox, the outbox and the audit log all live in one Postgres database.

- **Why pg-boss, not Redis or a hosted queue:** a job can be created in the **same transaction** as the data that caused it, so there is no window where one commits and the other doesn't. One fewer service to run, secure and back up. `SKIP LOCKED` gives safe concurrent consumers.
- **Cost:** Postgres does the queue's polling and locking. Fine at this scale (a few thousand jobs a day); a high-throughput system would want a dedicated broker.

## Idempotent storage: natural keys and content hashes

Every item has a natural key from its source (`owner/repo#123`, a calendar event id, a page URL) with a unique constraint per workspace and source. Writes are `INSERT … ON CONFLICT … DO UPDATE … WHERE content_hash IS DISTINCT FROM excluded.content_hash`.

- **Why:** a sync can be retried, replayed or run twice at once and still store each item exactly once. An unchanged item writes nothing: no row version, no change-log row, no outbox event. Re-upserting 10,000 unchanged items takes about 200 ms and writes nothing (EXPERIMENTS.md, 2026-12-01).
- **One transaction per page:** items, their change-log rows, outbox events and the sync cursor commit together. A crash between pages resumes from the last committed cursor; a crash inside a page rolls the whole page back.
- **Proof:** `make chaos` kills the worker with `kill -9` mid-sync, restarts the database mid-sync, makes the provider fail and repeats webhooks, then checks every item is stored exactly once.

## Outbox for events, at-least-once

Change events are written to an `outbox` table inside the upsert transaction. A relay publishes them to the queue and marks them delivered.

- **Why:** publishing straight to a queue after commit can lose the event if the process dies in between; publishing before commit can announce a change that rolled back. The outbox makes the event exactly as durable as the data.
- **Cost:** delivery is at-least-once, so consumers must be idempotent (they are: they upsert or enqueue singleton jobs).

## Webhooks: a small intake, an inbox, then the hub

GitHub webhooks go to the Go intake, which checks the HMAC signature in constant time, stores the raw delivery once (`UNIQUE (provider, delivery_id)`), announces it with `NOTIFY` and answers 202. It does nothing else. The hub processes the inbox and, for issue and pull-request events, queues a targeted sync of the sources that watch that repository.

- **Why a separate process:** the intake must answer fast and stay up when the hub is busy or redeploying; GitHub gives up on slow endpoints. A static Go binary in a distroless image starts in milliseconds and has almost no attack surface.
- **Why re-sync instead of trusting the payload:** the webhook says _something changed_; the sync fetches the current truth through the same idempotent path as scheduled syncs. A replayed or reordered event can't write stale data.
- **Duplicates:** ten copies of one delivery become one inbox row and one sync job.
- **Test deliveries:** a second endpoint takes deliveries signed over `timestamp.body`, so a captured request stops working after five minutes. The daily smoke test uses it to check the path end to end.

## Syncing three different kinds of source

| Source          | Auth                                 | Incremental sync                                                                      | Failure handling                                                                                                  |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| GitHub          | fine-grained token, encrypted        | `since` cursor per repository (started 5 minutes early to cover clock skew) and ETags | stops when the rate limit is nearly spent and resumes at the reset time; a 401 marks the source `needs_reconnect` |
| Google Calendar | OAuth with state and PKCE, encrypted | sync token; a 410 (token expired) triggers a full re-sync                             | revoked consent marks the source `needs_reconnect`                                                                |
| Public feeds    | none; a fixed allow-list             | conditional requests (ETag, Last-Modified) and content hashes                         | robots.txt obeyed; a per-host circuit breaker opens after 3 failures so one dead site doesn't slow the others     |

All outbound requests share one HTTP client with timeouts, a response size cap (5 MB), retries on 502/503/504 with jittered backoff, and `Retry-After` support.

## Crawler safety (SSRF)

The crawler fetches URLs that come from feeds, which an attacker could control. Every request goes through one guard: the URL must be on the allow-list, every address its host resolves to must be public, the socket connects to the exact address that was checked (so a second DNS answer can't swap in an internal one), and each redirect hop is checked again. XML is parsed without entity expansion.

## Tenancy and keys

Every query goes through a workspace-scoped repository that adds `workspace_id = $1` itself; there is no function that takes SQL from a caller. Another workspace's id answers exactly like an unknown id (`NOT_FOUND`), so ids can't be probed.

API keys are random, shown once, and stored as a SHA-256 hash with an 8-character prefix for lookup and revocation. Scopes (`read`, `sync`, `admin`) are checked on every route and every MCP tool. Every key action, sync request, source change, replay and failed authentication writes a row to an append-only audit log (a trigger rejects updates and deletes).

## Credentials at rest

Provider tokens are encrypted with AES-256-GCM. The source id is the additional authenticated data, so a ciphertext copied onto another source fails to decrypt. Keys carry ids, so rotation is: add a new key first, re-encrypt with `cli rotate-credentials`, then remove the old one. Plaintext tokens exist only inside the sync function that uses them.

## MCP: tools for agents, results as untrusted data

The MCP server (stdio for desktop clients, Streamable HTTP for remote ones) acts as one API key and exposes five small tools. Synced issues, events and pages are written by other people, so every tool result is wrapped in `<untrusted-data>` with a notice that it is data, not instructions, and capped at 16 KB. The one tool that changes anything (`sync_now`) needs the `sync` scope and is limited to once per source every 5 minutes.

## Operations

- **Liveness vs readiness:** the platform probes `/health` (the process is up). `/ready` also checks the database and queue, with a one-second limit so a hanging database fails the probe instead of hanging it. A database blip doesn't make the platform restart a healthy process.
- **Observability:** JSON logs without secrets or content, Prometheus metrics, OpenTelemetry traces across HTTP, the queue and Postgres, and a public status page with counts only.
- **Deploys:** tagged commits only, migrations forward-only and applied under an advisory lock before serving, rollback by redeploying the previous tag.
- **Backups:** the provider's point-in-time history plus a weekly encrypted `pg_dump`; the restore is drilled and timed (docs/runbook.md).

## What it doesn't do

- Write back to any source.
- Connect anyone else's accounts: only the owner's own GitHub and calendar.
- Crawl beyond a fixed allow-list.
- Scale past one instance per role without more work (pg-boss handles several workers; the HTTP MCP sessions are held in memory).
