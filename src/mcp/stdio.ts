import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { authenticate } from "../api/keys.js";
import { loadConfig } from "../config.js";
import { createPool } from "../db/pool.js";
import { createBoss, ensureQueues, syncEnqueuer } from "../queue/boss.js";
import { createMcpServer } from "./server.js";

const INVALID_KEY =
	"HUB_MCP_KEY is missing or is not a valid, active API key. Create one with: cli key create <workspace> --scopes read";

// Resolves HUB_MCP_KEY once and builds a server bound to that key's
// workspace and scopes. Refuses (throws) without a valid key.
export async function openMcpSession(
	env: Record<string, string | undefined>,
): Promise<{
	server: McpServer;
	queueOpen: boolean;
	close: () => Promise<void>;
}> {
	const config = loadConfig(env);
	const key = config.secrets.mcpKey();
	const pool = createPool(config.secrets.databaseUrl());
	const identity = key ? await authenticate(pool, `Bearer ${key}`) : null;
	if (!identity) {
		await pool.end();
		throw new Error(INVALID_KEY);
	}
	// Only a key that may queue syncs needs a queue connection.
	const boss = identity.scopes.includes("sync")
		? createBoss(config.secrets.databaseUrl(), () => {}, { sendOnly: true })
		: undefined;
	if (boss) {
		try {
			await boss.start();
			await ensureQueues(boss);
		} catch (err) {
			await boss.stop({ graceful: false }).catch(() => {});
			await pool.end();
			throw err;
		}
	}
	const server = createMcpServer({
		pool,
		identity,
		enqueueSync: boss ? syncEnqueuer(boss, "mcp") : undefined,
		// The name and driver code only: messages can quote stored values.
		onError: (err) => {
			const e = err as { name?: string; code?: string };
			process.stderr.write(
				`mcp-integration-hub: tool failed: ${e.name ?? "Error"}${e.code ? ` (${e.code})` : ""}\n`,
			);
		},
	});
	// Idempotent: closing the server fires onclose, which may call this again.
	let closing: Promise<void> | undefined;
	return {
		server,
		queueOpen: boss !== undefined,
		close: () => {
			closing ??= (async () => {
				await server.close();
				await boss?.stop({ graceful: true });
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
