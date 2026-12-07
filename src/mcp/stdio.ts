import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { authenticate } from "../api/keys.js";
import { loadConfig } from "../config.js";
import { createPool } from "../db/pool.js";
import { createMcpServer } from "./server.js";

const INVALID_KEY =
	"HUB_MCP_KEY is missing or is not a valid, active API key. Create one with: cli key create <workspace> --scopes read";

// Resolves HUB_MCP_KEY once and builds a server bound to that key's
// workspace and scopes. Refuses (throws) without a valid key.
export async function openMcpSession(
	env: Record<string, string | undefined>,
): Promise<{ server: McpServer; close: () => Promise<void> }> {
	const config = loadConfig(env);
	const key = config.secrets.mcpKey();
	const pool = createPool(config.secrets.databaseUrl());
	const identity = key ? await authenticate(pool, `Bearer ${key}`) : null;
	if (!identity) {
		await pool.end();
		throw new Error(INVALID_KEY);
	}
	const server = createMcpServer({ pool, identity });
	// Idempotent: closing the server fires onclose, which may call this again.
	let closing: Promise<void> | undefined;
	return {
		server,
		close: () => {
			closing ??= (async () => {
				await server.close();
				await pool.end();
			})();
			return closing;
		},
	};
}

// stdout is the protocol channel: nothing else may be written there.
// Problems go to stderr, and a refused start exits with code 1.
async function run(): Promise<void> {
	try {
		const session = await openMcpSession(process.env);
		session.server.server.onclose = () => {
			void session.close();
		};
		await session.server.connect(new StdioServerTransport());
	} catch (err) {
		process.stderr.write(`mcp-integration-hub: ${(err as Error).message}\n`);
		process.exit(1);
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	void run();
}
