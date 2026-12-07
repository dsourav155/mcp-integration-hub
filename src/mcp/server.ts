import {
	McpServer,
	type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	CallToolRequestSchema,
	type CallToolResult,
	McpError,
	ErrorCode as McpErrorCode,
	type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type pg from "pg";
import { z } from "zod";
import type { ApiKeyIdentity, Scope } from "../api/keys.js";
import { itemView, sourceView } from "../api/views.js";
import { ApiError, type ErrorCode } from "../core/errors.js";
import { forWorkspace } from "../db/repo.js";
import { VERSION } from "../index.js";
import { type EnqueueSync, requestSync } from "../sources/request-sync.js";
import { wrapUntrusted } from "./untrusted.js";

/** get_item returns at most this many bytes of an item's body. */
export const BODY_CAP_BYTES = 8 * 1024;

// Tool errors carry the same code and message as the REST envelope.
export const toolError = (
	code: ErrorCode,
	message: string,
	extra: {
		details?: { path: string; message: string }[];
		retry_after_seconds?: number;
	} = {},
): CallToolResult => ({
	isError: true,
	content: [
		{ type: "text", text: JSON.stringify({ code, message, ...extra }) },
	],
});

// Cuts text to at most `max` UTF-8 bytes without splitting a character.
export function capUtf8(
	text: string,
	max: number,
): { text: string; truncated: boolean } {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= max) return { text, truncated: false };
	let end = max;
	// Step back over continuation bytes (10xxxxxx) to a character start.
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

/** sync_now accepts one request per source in this many seconds. */
export const SYNC_INTERVAL_SECONDS = 5 * 60;

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

type Shape = z.ZodRawShape;

/** What a tool returns, and where its content came from (the wrapper's label). */
interface ToolOutput {
	source: string;
	data: unknown;
}

interface Tool {
	scope: Scope;
	input: z.ZodObject<Shape>;
	run: (args: never) => Promise<ToolOutput>;
}

// An MCP server acting as one API key: its workspace and scopes are fixed
// when the server is created, and every tool reads through the same
// workspace-scoped repository as the REST API.
export function createMcpServer(deps: {
	pool: pg.Pool;
	identity: ApiKeyIdentity;
	/** Queues a sync; undefined when this process can't. */
	enqueueSync?: EnqueueSync;
	onError?: (err: unknown) => void;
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
	const tools = new Map<string, Tool>();
	const unused: ToolCallback<Shape> = async () =>
		toolError("INTERNAL_ERROR", "internal error");

	// The SDK publishes each tool and its JSON Schema; calls go through the
	// handler below so errors come back as the hub's {code, message}.
	function tool<S extends Shape>(
		name: string,
		config: {
			title: string;
			description: string;
			scope: Scope;
			input: S;
			annotations?: ToolAnnotations;
		},
		run: (args: z.infer<z.ZodObject<S>>) => Promise<ToolOutput>,
	): void {
		server.registerTool(
			name,
			{
				title: config.title,
				description: config.description,
				inputSchema: config.input as Shape,
				annotations: config.annotations ?? READ_ONLY,
			},
			// Never called: the handler below answers every tools/call.
			unused,
		);
		tools.set(name, {
			scope: config.scope,
			input: z.object(config.input),
			run: run as Tool["run"],
		});
	}

	tool(
		"list_sources",
		{
			title: "List sources",
			description:
				"List the connected sources (GitHub, Google Calendar, web feeds) with their status and last sync time.",
			scope: "read",
			input: {},
		},
		async () => ({
			source: "hub",
			data: (await repo.listSourceSummaries()).map(sourceView),
		}),
	);

	tool(
		"search_items",
		{
			title: "Search items",
			description:
				"Full-text search across synced issues, pull requests, calendar events and feed articles. Supports quoted phrases, OR and -exclusions. Title matches rank first. Returns ids to pass to get_item.",
			scope: "read",
			input: {
				query: z.string().trim().min(1).max(200).describe("What to search for"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(20)
					.default(10)
					.describe("Maximum results (default 10)"),
			},
		},
		async ({ query, limit }) => {
			const results = await repo.searchItems(query, limit);
			return {
				source: "items",
				data: {
					results: results.map((r) => ({
						id: r.id,
						title: r.title,
						url: r.url,
						snippet: r.snippet,
					})),
				},
			};
		},
	);

	tool(
		"get_item",
		{
			title: "Get item",
			description: `Get one item by id with its text body (cut to ${BODY_CAP_BYTES / 1024} KB; body_truncated says when).`,
			scope: "read",
			input: { id: z.string().min(1).max(64).describe("An item id") },
		},
		async ({ id }) => {
			const item = await repo.getItem(id);
			if (!item) throw new ApiError("NOT_FOUND", "not found");
			const { body, ...rest } = itemView(item);
			const capped = body === null ? null : capUtf8(body, BODY_CAP_BYTES);
			// Labelled with the kind of source the content came from.
			const source = await repo.getSource(item.sourceId);
			return {
				source: source?.kind ?? "items",
				data: {
					...rest,
					body: capped?.text ?? null,
					body_truncated: capped?.truncated ?? false,
				},
			};
		},
	);

	tool(
		"recent_changes",
		{
			title: "Recent changes",
			description:
				"What changed lately (items created, updated or deleted), newest first, with titles. Pass since to look back to a point in time.",
			scope: "read",
			input: {
				since: z.iso
					.datetime({ offset: true })
					.optional()
					.describe("Only changes at or after this ISO 8601 time"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.default(20)
					.describe("Maximum changes (default 20)"),
			},
		},
		async ({ since, limit }) => {
			const page = await repo.listChangesPage({
				since,
				limit,
				newestFirst: true,
			});
			return {
				source: "items",
				data: {
					changes: page.changes.map((c) => ({
						item_id: c.itemId,
						title: c.title,
						change: c.change,
						at: c.at.toISOString(),
					})),
					more: page.more,
				},
			};
		},
	);

	tool(
		"sync_now",
		{
			title: "Sync a source now",
			description: `Queue a fresh sync of one source (ids from list_sources). Allowed once per source every ${SYNC_INTERVAL_SECONDS / 60} minutes; new data appears in search after the sync runs.`,
			scope: "sync",
			input: {
				source_id: z.string().min(1).max(64).describe("A source id"),
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
		},
		async ({ source_id }) => {
			const { jobId } = await requestSync(deps, {
				workspaceId: identity.workspaceId,
				sourceId: source_id,
				actor: identity.prefix,
				minIntervalSeconds: SYNC_INTERVAL_SECONDS,
			});
			return { source: "hub", data: { queued: true, job_id: jobId } };
		},
	);

	// Installed after the tools: registering them declares the capability.
	server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const name = request.params.name;
		const found = tools.get(name);
		if (!found) {
			throw new McpError(McpErrorCode.InvalidParams, `Tool ${name} not found`);
		}
		if (!identity.scopes.includes(found.scope)) {
			return toolError(
				"FORBIDDEN",
				`this key does not have the ${found.scope} scope`,
			);
		}
		const parsed = found.input.safeParse(request.params.arguments ?? {});
		if (!parsed.success) {
			return toolError("VALIDATION_ERROR", "invalid input", {
				details: parsed.error.issues.map((i) => ({
					path: i.path.join("."),
					message: i.message,
				})),
			});
		}
		try {
			const out = await found.run(parsed.data as never);
			// Everything a tool returns is marked as untrusted data.
			return {
				content: [{ type: "text", text: wrapUntrusted(out.data, out.source) }],
			};
		} catch (err) {
			if (err instanceof ApiError) {
				return toolError(
					err.code,
					err.message,
					err.retryAfterSeconds === undefined
						? {}
						: { retry_after_seconds: err.retryAfterSeconds },
				);
			}
			deps.onError?.(err);
			return toolError("INTERNAL_ERROR", "internal error");
		}
	});

	return server;
}
