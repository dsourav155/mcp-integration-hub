# mcp-integration-hub

[![ci](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/ci.yml) [![chaos](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/chaos.yml/badge.svg)](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/chaos.yml) [![smoke](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/smoke.yml/badge.svg)](https://github.com/dsourav155/mcp-integration-hub/actions/workflows/smoke.yml)

AI agents are only as useful as the data they can reach, and that data lives in other people's systems, which are slow, rate-limited, change without warning, send the same event twice and go down halfway through a sync. **mcp-integration-hub** syncs three very different sources (GitHub issues and pull requests, a Google Calendar, and allow-listed public feeds and pages) into Postgres through a durable queue, stores every record exactly once, reacts to GitHub webhooks within seconds through a small Go intake, and serves the data to apps over REST and to AI agents over MCP. The point is not the three sources: it is that the whole path (source → durable jobs → idempotent storage → agent tools → monitoring → deploy) keeps working when the outside world misbehaves.

- **Live:** [status page](https://hub-6m96.onrender.com/) · [API docs](https://hub-6m96.onrender.com/docs) · [OpenAPI](https://hub-6m96.onrender.com/openapi.json). Free hosting sleeps when idle, so the first request can take up to a minute.
- **Demo video (2 minutes):** coming soon.
- **Read next:** [design notes](docs/design.md) · [runbook](docs/runbook.md) · [security policy](SECURITY.md) · [experiment journal](EXPERIMENTS.md) · [MCP client setup](docs/mcp-clients.md)

## Architecture

```mermaid
flowchart LR
    GH[GitHub] -- signed webhook --> IN[Go intake]
    IN -- store once --> INBOX[(inbox)]
    subgraph PG[Postgres]
        INBOX
        Q[(pg-boss queue)]
        ITEMS[(items + change log)]
        OUT[(outbox)]
        AUDIT[(audit log)]
    end
    CRON[schedule every 15 min] --> Q
    INBOX -- targeted sync --> Q
    Q --> W[worker]
    W -- token, OAuth, allow-list --> SRC[GitHub · Google Calendar · public feeds]
    W -- one transaction per page --> ITEMS
    W --> OUT
    OUT -- relay --> Q
    APPS[apps] -- REST + API key --> API[Fastify API]
    AGENTS[AI agents] -- MCP: stdio or HTTP --> MCP[MCP server]
    API --> ITEMS
    MCP --> ITEMS
```

One Node process runs any of three roles (`api`, `worker`, `mcp`); the Go intake is a separate binary. Both talk only to Postgres. The [design notes](docs/design.md) explain each decision and what it costs.

## Prove it

`make chaos` runs the real worker as its own process from the build against local Postgres, a fake GitHub serving 5,000 invented issues, and the real Go intake. Then it breaks things and checks that every item is still stored exactly once:

```text
==> chaos results
1 kill -9 mid-sync     items 5000  distinct 5000  created 5000  killed at 2100 items; finished 33 s later; job retried 0x
2 database restart     items 5000  distinct 5000  created 5000  restarted at 2100 items; finished 45 s later; job retried 0x; worker alive: true
3 provider errors      items 250  distinct 250  created 250  6 requests for 3 pages (2x 502, 1x 429); job retried 0x; 4.1 s
4 duplicate webhooks   items 30  distinct 30  created 30  10 deliveries -> 1 inbox row(s), 1 sync job(s)
```

Each case checks that the item count equals the distinct count: nothing lost, nothing stored twice. It runs nightly in CI; [EXPERIMENTS.md](EXPERIMENTS.md#2026-12-07--chaos-suite-kill-restart-provider-errors-duplicate-webhooks) records how the first runs failed and what was fixed. Other measurements, each with the prediction written before running and why the result differed ([EXPERIMENTS.md](EXPERIMENTS.md)):

- **Idempotent upsert:** re-upserting 10,000 unchanged items writes nothing (0 changes, 0 outbox rows) and takes about 200 ms.
- **Search under load:** 20 requests a second for 60 seconds over 10,000 items: p50 25 ms, p95 47–49 ms, p99 54–81 ms, all 200 (target: p95 under 150 ms).
- **Restore drill:** an encrypted production backup restored into a database branch in 1 min 08 s, every table's row count matching ([runbook](docs/runbook.md#restore-from-a-backup)).
- **Daily smoke test** against the live service: readiness, an authenticated search, the MCP tool list, no source waiting for a reconnect, and a signed webhook processed end to end.

## Run it locally

Needs Node 22 (`.nvmrc`), pnpm through Corepack (`corepack enable`), Docker, and Go 1.23 or newer for the intake.

```bash
git clone https://github.com/dsourav155/mcp-integration-hub.git
cd mcp-integration-hub
make setup        # exact dependencies, and the secret-scanning commit hook
make db-up        # Postgres 16 in Docker, on 127.0.0.1:5432
make test         # unit and integration tests
make chaos        # the failure suite above (about 2 minutes)
```

Start the hub with a fresh encryption key, then sync the public feeds:

```bash
cp .env.example .env
printf 'HUB_ENCRYPTION_KEYS=k1:%s\n' "$(openssl rand -base64 32)" >> .env
set -a; source .env; set +a
make migrate
make cli ARGS="workspace create Demo"                       # prints ws_…
make cli ARGS="key create <workspace-id> --scopes read,sync" # prints hub_… once
make cli ARGS="source add crawl --workspace <workspace-id>"  # prints the source id
make cli ARGS="sync <source-id>"                             # fetches the allow-listed feeds
make start                                                   # API, worker and MCP on :8080
```

In another terminal, search what was synced; then open http://localhost:8080/ (status page) and http://localhost:8080/docs (interactive API docs) in a browser:

```bash
curl -s -H "Authorization: Bearer <key>" "http://localhost:8080/v1/search?q=postgres&limit=3"
```

GitHub sources take a fine-grained token at a hidden prompt (`make cli ARGS="source add github --workspace <id> --repos owner/name"`); Google Calendar needs your own OAuth client (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) and `make cli ARGS="connect google --workspace <id>"`.

## Use it from an AI client (MCP)

The hub is an MCP server with five tools: `list_sources`, `search_items`, `get_item`, `recent_changes` and `sync_now`. It speaks stdio (desktop and command-line AI clients) and Streamable HTTP (`/mcp`, for clients that take a URL, such as MCP Inspector). Every result is wrapped as untrusted data, because synced issues and pages are other people's text. Setup for each client: [docs/mcp-clients.md](docs/mcp-clients.md).

## REST API

Every response is `{ok, data, error, request_id}`; errors carry a stable code. Keys have scopes (`read`, `sync`, `admin`) and a limit of 120 requests a minute.

| Endpoint                     | Scope | What it does                                       |
| ---------------------------- | ----- | -------------------------------------------------- |
| `GET /v1/sources`            | read  | the workspace's sources, status and last sync      |
| `GET /v1/search?q=`          | read  | full-text search: phrases, `OR`, `-exclusions`     |
| `GET /v1/items/:id`          | read  | one item                                           |
| `GET /v1/changes?since=`     | read  | what changed since a time, with a resumable cursor |
| `POST /v1/sources/:id/sync`  | sync  | queue a sync now                                   |
| `GET /health`, `/ready`, `/` | none  | liveness, readiness, status page                   |

The full schema is at `/openapi.json` and browsable at `/docs`.

## Operations

- **Deploy:** two free Docker web services on Render from [`render.yaml`](render.yaml), Postgres on Neon. Deploys are manual from a release tag; migrations are forward-only and run under a lock before serving.
- **Production tasks:** `make migrate-prod` (lists, asks, applies), `make backup` (encrypted `pg_dump`), `make smoke URL=…` (the daily smoke test, on demand).
- **Incidents:** [docs/runbook.md](docs/runbook.md) covers provider outages, rate-limit storms, dead letters, leaked secrets, a full database and bad deploys; [postmortems](docs/postmortems/) record drills.
- **Every command:** `make help`.

## Who this is for

Built to show, with evidence, the skills that backend and AI-integration roles ask for, quoted from real job posts:

- "Good understanding of AI agents (ideally MCP and tool calls)."
- "You need to be extremely good at TypeScript and Go."
- "Experience building and maintaining integrations with third-party platforms and managing external dependencies."
- "Experience with async workflows, queues, and third-party integrations"
- "Strong backend fundamentals: data modeling, Postgres, async/queue-driven systems, idempotency, and designing for failure"
- "Comfort owning a feature across the stack: DB → API → infra → tests → deploy → monitoring"
- "Experience building data ingestion or crawling systems at scale, and comfortable dealing with unreliable external sources."
- "production-grade APIs and distributed systems"
- "Experience building AI systems (MCPs, Agents, misc LLM provider APIs, etc.)"
