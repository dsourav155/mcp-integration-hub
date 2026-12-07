import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { requireScope } from "../api/auth.js";
import type { ApiKeyIdentity } from "../api/keys.js";
import { ApiError } from "../core/errors.js";
import type { EnqueueSync } from "../sources/request-sync.js";
import { createMcpServer } from "./server.js";

export interface McpHttpOptions {
	/** Browser origins allowed to call /mcp; requests without Origin are allowed. */
	allowedOrigins: readonly string[];
	maxSessions?: number;
	maxSessionsPerKey?: number;
	/** A session unused for this long is closed. */
	idleMs?: number;
	/** How often idle sessions are looked for. */
	sweepMs?: number;
}

interface Session {
	keyId: string;
	server: McpServer;
	transport: StreamableHTTPServerTransport;
	lastUsed: number;
}

const DEFAULTS = {
	maxSessions: 200,
	maxSessionsPerKey: 10,
	idleMs: 30 * 60 * 1000,
	sweepMs: 60 * 1000,
};

const sessionHeader = (req: FastifyRequest) => {
	const value = req.headers["mcp-session-id"];
	return typeof value === "string" ? value : undefined;
};

// Streamable HTTP at /mcp. The API's onRequest auth runs first on every
// request (key, scope, failed-auth throttle), then the per-key rate limit.
// Each session holds an MCP server bound to the key that opened it; a
// session answers only that key, and only while the key stays valid.
export function registerMcpHttp(
	app: FastifyInstance,
	deps: {
		pool: pg.Pool;
		enqueueSync?: EnqueueSync;
		onError?: (err: unknown) => void;
	},
	options: McpHttpOptions,
): void {
	const limits = { ...DEFAULTS, ...options };
	const allowed = new Set(options.allowedOrigins);
	const sessions = new Map<string, Session>();

	const closeSession = async (id: string) => {
		const session = sessions.get(id);
		if (!session) return;
		sessions.delete(id);
		await session.server.close().catch(() => {});
	};

	const sweep = setInterval(() => {
		const cutoff = Date.now() - limits.idleMs;
		for (const [id, session] of sessions) {
			if (session.lastUsed < cutoff) void closeSession(id);
		}
	}, limits.sweepMs);
	sweep.unref();
	app.addHook("onClose", async () => {
		clearInterval(sweep);
		await Promise.all([...sessions.keys()].map(closeSession));
	});

	// Browsers send Origin; a page on another site must not drive the tools
	// (DNS rebinding, cross-site requests). Non-browser clients send none.
	const checkOrigin = (req: FastifyRequest) => {
		const origin = req.headers.origin;
		if (origin !== undefined && !allowed.has(origin)) {
			throw new ApiError(
				"FORBIDDEN",
				"this origin may not use the MCP endpoint",
			);
		}
	};

	async function openSession(identity: ApiKeyIdentity): Promise<Session> {
		const own = [...sessions.values()].filter(
			(s) => s.keyId === identity.keyId,
		).length;
		if (
			own >= limits.maxSessionsPerKey ||
			sessions.size >= limits.maxSessions
		) {
			throw new ApiError(
				"RATE_LIMITED",
				"too many open MCP sessions; close one or wait for idle ones to expire",
				{ retryAfterSeconds: 60 },
			);
		}
		const server = createMcpServer({
			pool: deps.pool,
			identity,
			enqueueSync: deps.enqueueSync,
			onError: deps.onError,
		});
		const session: Session = {
			keyId: identity.keyId,
			server,
			lastUsed: Date.now(),
			transport: new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				enableJsonResponse: true,
				onsessioninitialized: (id) => {
					sessions.set(id, session);
				},
				onsessionclosed: (id) => {
					sessions.delete(id);
				},
			}),
		};
		await server.connect(session.transport);
		return session;
	}

	async function handle(req: FastifyRequest, reply: FastifyReply) {
		checkOrigin(req);
		const identity = req.auth as ApiKeyIdentity;
		const id = sessionHeader(req);
		let session: Session;
		if (id !== undefined) {
			const found = sessions.get(id);
			// Another key's session looks exactly like one that doesn't exist.
			if (!found || found.keyId !== identity.keyId) {
				throw new ApiError("NOT_FOUND", "unknown or expired MCP session");
			}
			session = found;
		} else if (req.method === "POST" && isInitializeRequest(req.body)) {
			session = await openSession(identity);
		} else {
			throw new ApiError(
				"VALIDATION_ERROR",
				"start a session with an initialize request",
			);
		}
		session.lastUsed = Date.now();

		// The transport writes the response itself; carry over the headers the
		// API has set so far (request id, security headers).
		for (const [name, value] of Object.entries(reply.getHeaders())) {
			if (value !== undefined) reply.raw.setHeader(name, value);
		}
		reply.hijack();
		try {
			await session.transport.handleRequest(req.raw, reply.raw, req.body);
		} catch (err) {
			deps.onError?.(err);
			if (!reply.raw.headersSent) {
				reply.raw.statusCode = 500;
				reply.raw.setHeader("content-type", "application/json");
				reply.raw.end(
					JSON.stringify({
						ok: false,
						data: null,
						error: { code: "INTERNAL_ERROR", message: "internal error" },
						request_id: req.id,
					}),
				);
			} else {
				reply.raw.end();
			}
		}
	}

	const route = (summary: string) => ({
		...requireScope("read"),
		schema: {
			summary,
			response: {
				200: z
					.unknown()
					.describe("A JSON-RPC response (or an event stream for GET)"),
			},
		},
	});
	app.post(
		"/mcp",
		route(
			"MCP Streamable HTTP: send a JSON-RPC message (start with initialize)",
		),
		handle,
	);
	app.get(
		"/mcp",
		route("MCP Streamable HTTP: open the server event stream"),
		handle,
	);
	app.delete("/mcp", route("MCP Streamable HTTP: end the session"), handle);
}
