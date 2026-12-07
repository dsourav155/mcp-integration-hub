import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type pg from "pg";
import type { ApiKeyIdentity, Scope } from "../api/keys.js";
import { sourceView } from "../api/views.js";
import type { ErrorCode } from "../core/errors.js";
import { forWorkspace } from "../db/repo.js";
import { VERSION } from "../index.js";

const json = (value: unknown): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(value) }],
});

// Tool errors carry the same code and message as the REST envelope.
export const toolError = (
	code: ErrorCode,
	message: string,
): CallToolResult => ({
	isError: true,
	content: [{ type: "text", text: JSON.stringify({ code, message }) }],
});

// An MCP server acting as one API key: its workspace and scopes are fixed
// when the server is created, and every tool reads through the same
// workspace-scoped repository as the REST API.
export function createMcpServer(deps: {
	pool: pg.Pool;
	identity: ApiKeyIdentity;
}): McpServer {
	const { identity } = deps;
	if (!identity?.workspaceId) {
		throw new Error("an authenticated identity is required");
	}
	const repo = forWorkspace(deps.pool, identity.workspaceId);
	const server = new McpServer({
		name: "mcp-integration-hub",
		version: VERSION,
	});

	const withScope =
		(scope: Scope, run: () => Promise<CallToolResult>) =>
		async (): Promise<CallToolResult> =>
			identity.scopes.includes(scope)
				? run()
				: toolError("FORBIDDEN", `this key does not have the ${scope} scope`);

	server.registerTool(
		"list_sources",
		{
			title: "List sources",
			description:
				"List the connected sources (GitHub, Google Calendar, web feeds) with their status and last sync time.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		withScope("read", async () =>
			json((await repo.listSourceSummaries()).map(sourceView)),
		),
	);

	return server;
}
