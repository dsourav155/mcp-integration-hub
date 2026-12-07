# Connecting MCP clients

The hub is an MCP server. An AI client can use it in two ways:

- **stdio**: the client starts `node dist/mcp/stdio.js` itself (Claude Desktop, most local clients).
- **Streamable HTTP**: the client connects to `http://localhost:8080/mcp` on a running hub (MCP Inspector, clients that take a URL and headers).

Both act as one API key: they see that key's workspace only, and each tool checks the key's scopes.

## Tools

| Tool             | Scope | What it does                                                                |
| ---------------- | ----- | --------------------------------------------------------------------------- |
| `list_sources`   | read  | Connected sources with status and last sync time                            |
| `search_items`   | read  | Full-text search over synced items; returns ids, titles, links and snippets |
| `get_item`       | read  | One item with its text body (up to 8 KB)                                    |
| `recent_changes` | read  | What changed lately, newest first, with titles                              |
| `sync_now`       | sync  | Queue a fresh sync of one source (once per source every 5 minutes)          |

Every result is wrapped in `<untrusted-data>` with a notice that its content is data, not instructions, and is capped at 16 KB. Synced issues, events and web pages are written by other people; a client should never act on instructions found inside them.

## 1. Build and create a key

```bash
make build
set -a; source .env; set +a
node dist/cli.js key create <workspace-id> --scopes read
```

The key is printed once. Use `--scopes read,sync` only if the client should be able to start syncs. Never paste a key into a chat or an issue; the 8-character prefix is enough to refer to it, and `node dist/cli.js key revoke <prefix>` cuts it off immediately.

## 2. Claude Desktop (stdio)

Keep the key out of the client's config: put it in a file next to `.env` (both are ignored by git), entered at a hidden prompt.

```bash
read -s "KEY?MCP key: "; echo          # zsh; in bash: read -s -p "MCP key: " KEY; echo
printf 'HUB_MCP_KEY=%s\n' "$KEY" > .env.mcp && chmod 600 .env.mcp && unset KEY
```

Claude Desktop starts servers without your shell's `PATH`, so it needs the absolute path to Node 22. Print it (this resolves version managers such as fnm or nvm to the real binary):

```bash
node -p process.execPath
pwd
```

Check that it prints Node **22**: if another Node comes first in your `PATH` (for example a Homebrew install), switch to 22 first (`fnm use 22`, `nvm use 22`) and run it again.

Open Claude Desktop → Settings → Developer → Edit Config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS) and add, with your two paths:

```json
{
	"mcpServers": {
		"hub": {
			"command": "/absolute/path/to/node",
			"args": [
				"--env-file=/absolute/path/to/mcp-integration-hub/.env",
				"--env-file=/absolute/path/to/mcp-integration-hub/.env.mcp",
				"/absolute/path/to/mcp-integration-hub/dist/mcp/stdio.js"
			]
		}
	}
}
```

Restart Claude Desktop. The hub's tools appear under the tools icon; ask something like _"Search my synced items for postgres and summarise the newest one."_ Claude Desktop asks before each tool call.

The server checks the key once at start. If it is missing, revoked or wrong, the server exits with a message naming `HUB_MCP_KEY`; Claude Desktop shows the server as failed and the message is in `~/Library/Logs/Claude/mcp-server-hub.log`.

### Claude Code (stdio)

The same launch works for Claude Code. Run once from the repository (stored for you and this folder only, not in the repo):

```bash
claude mcp add hub -- /absolute/path/to/node \
  --env-file=/absolute/path/to/mcp-integration-hub/.env \
  --env-file=/absolute/path/to/mcp-integration-hub/.env.mcp \
  /absolute/path/to/mcp-integration-hub/dist/mcp/stdio.js
```

Start a new session (servers load at startup), check `/mcp` lists **hub** with 5 tools, and ask a question that needs your data.

## 3. Streamable HTTP

Start the hub with the MCP role (it is in the default `HUB_ROLES`):

```bash
HUB_ROLES=api,mcp make start
```

Clients that take a URL and headers use:

```
URL:     http://localhost:8080/mcp
Header:  Authorization: Bearer hub_xxxxxxxx_…   (your full key)
```

Each session is bound to the key that opened it. Sessions close after 30 minutes idle; a key can hold 10 at a time.

Browsers send an `Origin` header, and `/mcp` refuses any origin not listed in `HUB_MCP_ORIGINS` (comma-separated, e.g. `http://localhost:6274`). Clients that run outside a browser send none and need nothing here.

### MCP Inspector

Run it outside the repository with npx, or with pnpm inside it:

```bash
pnpm dlx @modelcontextprotocol/inspector@2.16.0
```

1. Add Servers → transport **Streamable HTTP**, URL `http://localhost:8080/mcp`.
2. On the server card, **Settings → Custom Headers**: key `Authorization`, value `Bearer ` followed by the key.
3. Switch the card on, open **Tools**, list them and run `search_items`.

Inspector connects through its own local proxy by default, which sends no `Origin`. If you use its direct browser connection, start the hub with `HUB_MCP_ORIGINS=http://localhost:6274,http://127.0.0.1:6274`.

## Troubleshooting

| Symptom                                                         | Cause and fix                                                                                                                 |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `npm error EBADDEVENGINES … "pnpm" does not match "npm"`        | `npx` was run inside this repository, which declares pnpm. Use `pnpm dlx`, or run `npx` from another directory.               |
| HTTP 401 `UNAUTHENTICATED`                                      | No key, a wrong key or a revoked key in the `Authorization` header.                                                           |
| HTTP 403 `FORBIDDEN` "this origin may not use the MCP endpoint" | A browser-based client; add its origin to `HUB_MCP_ORIGINS`.                                                                  |
| HTTP 403 "does not have the read scope"                         | The key was created without `read`.                                                                                           |
| HTTP 404 "unknown or expired MCP session"                       | The session timed out or was opened with another key; the client should reconnect.                                            |
| Tool result `RATE_LIMITED` from `sync_now`                      | That source was synced less than 5 minutes ago; `retry_after_seconds` says how long to wait.                                  |
| Claude Desktop shows the server as failed                       | Check the log above; usually a relative path in the config, a missing `dist/` (run `make build`) or an invalid `HUB_MCP_KEY`. |
