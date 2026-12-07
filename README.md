# mcp-integration-hub

Syncs GitHub, Google Calendar and public feeds into Postgres and exposes them to apps over REST and to AI agents over MCP.

## Setup

    make setup
    make check

Requires Node 22 (see `.nvmrc`) and pnpm.

## Use it from an AI client (MCP)

The hub serves five tools (search, get, recent changes, list sources, sync now) over stdio and Streamable HTTP. See [docs/mcp-clients.md](docs/mcp-clients.md) for Claude Desktop and MCP Inspector setup.
