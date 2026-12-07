import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey, revokeKey } from "../../src/api/keys.js";
import { loadConfig } from "../../src/config.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const ALLOWED = "https://inspector.example.test";
const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const INITIALIZE = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "raw-test", version: "1.0.0" },
	},
};

describe("p7 MCP over Streamable HTTP with API key auth", () => {
	let db: TestDb;
	let app: FastifyInstance;
	let base: string;
	let queued: string[];

	async function start(
		mcp: { maxSessionsPerKey?: number; idleMs?: number } = {},
	) {
		app = buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
			enqueueSync: async (source) => {
				queued.push(source.id);
				return "job-1";
			},
			mcp: { allowedOrigins: [ALLOWED], sweepMs: 20, ...mcp },
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		base = `http://127.0.0.1:${address.port}`;
	}

	// A raw POST to /mcp, for the cases the SDK client won't produce.
	function post(
		body: unknown,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify(body),
		});
	}

	async function initialize(key: string, headers: Record<string, string> = {}) {
		const res = await post(INITIALIZE, {
			authorization: `Bearer ${key}`,
			...headers,
		});
		return { res, sessionId: res.headers.get("mcp-session-id") };
	}

	async function sdkClient(key: string) {
		const transport = new StreamableHTTPClientTransport(
			new URL(`${base}/mcp`),
			{
				requestInit: { headers: { authorization: `Bearer ${key}` } },
			},
		);
		const client = new Client({ name: "sdk-test", version: "1.0.0" });
		await client.connect(transport);
		return { client, transport };
	}

	beforeAll(async () => {
		db = await createTestDb("mcphttp");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		queued = [];
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A'), ('ws_b', 'B')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_a', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub"]}'),
			 ('src_b', 'ws_b', 'github', 'healthy', '{"account":"other","repos":["x/y"]}')`,
		);
	});

	afterEach(async () => {
		await app?.close();
	});

	it("refuses a request without a key, or with a bad one, with the API's 401", async () => {
		await start();
		for (const authorization of [
			undefined,
			`Bearer hub_ZZZZZZZZ_${"a".repeat(32)}`,
		]) {
			const res = await post(
				INITIALIZE,
				authorization ? { authorization } : {},
			);
			expect(res.status, String(authorization)).toBe(401);
			expect(await res.json()).toMatchObject({
				ok: false,
				error: { code: "UNAUTHENTICATED" },
			});
			expect(res.headers.get("mcp-session-id")).toBeNull();
		}
	});

	it("refuses an Origin that isn't allowed with 403; an allowed or absent Origin works", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		for (const origin of [
			"https://evil.example",
			"null",
			"http://inspector.example.test",
		]) {
			const { res, sessionId } = await initialize(key, { origin });
			expect(res.status, origin).toBe(403);
			expect(await res.json(), origin).toMatchObject({
				ok: false,
				error: { code: "FORBIDDEN" },
			});
			expect(sessionId, origin).toBeNull();
		}
		const allowed = await initialize(key, { origin: ALLOWED });
		expect(allowed.res.status).toBe(200);
		const absent = await initialize(key);
		expect(absent.res.status).toBe(200);
	});

	it("serves the same tools to an SDK client, bound to the key's workspace, with a random session id", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["read", "sync"]);
		const { client, transport } = await sdkClient(key);
		try {
			expect(transport.sessionId).toMatch(UUID);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual([
				"get_item",
				"list_sources",
				"recent_changes",
				"search_items",
				"sync_now",
			]);
			const sources = await client.callTool({
				name: "list_sources",
				arguments: {},
			});
			const text = (sources.content as { text: string }[])[0]?.text ?? "";
			expect(JSON.parse(text).map((s: { id: string }) => s.id)).toEqual([
				"src_a",
			]);
			const sync = await client.callTool({
				name: "sync_now",
				arguments: { source_id: "src_a" },
			});
			expect(sync.isError).toBeFalsy();
			expect(queued).toEqual(["src_a"]);
		} finally {
			await client.close();
		}
	});

	it("keeps the API's security headers and request id on /mcp responses", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const { res } = await initialize(key);
		expect(res.status).toBe(200);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("x-request-id")).toBeTruthy();
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("a session answers only the key that opened it, and only while that key is live", async () => {
		await start();
		const a = await createKey(db.pool, "ws_a", ["read"]);
		const other = await createKey(db.pool, "ws_a", ["read"]);
		const { sessionId } = await initialize(a.key);
		const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
		const headers = (key: string) => ({
			authorization: `Bearer ${key}`,
			"mcp-session-id": sessionId as string,
			"mcp-protocol-version": "2025-06-18",
		});

		const stolen = await post(list, headers(other.key));
		expect(stolen.status).toBe(404);
		expect(await stolen.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

		const own = await post(list, headers(a.key));
		expect(own.status).toBe(200);

		await revokeKey(db.pool, a.prefix);
		const revoked = await post(list, headers(a.key));
		expect(revoked.status).toBe(401);
	});

	it("an unknown session is 404, and a first request that isn't initialize is refused", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const unknown = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{
				authorization: `Bearer ${key}`,
				"mcp-session-id": "6f1c1f6e-0000-4000-8000-000000000000",
			},
		);
		expect(unknown.status).toBe(404);
		const noSession = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{ authorization: `Bearer ${key}` },
		);
		expect(noSession.status).toBe(422);
		expect(await noSession.json()).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		});
	});

	it("DELETE ends a session", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const { sessionId } = await initialize(key);
		const del = await fetch(`${base}/mcp`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${key}`,
				"mcp-session-id": sessionId as string,
				"mcp-protocol-version": "2025-06-18",
			},
		});
		expect(del.status).toBe(200);
		const after = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{ authorization: `Bearer ${key}`, "mcp-session-id": sessionId as string },
		);
		expect(after.status).toBe(404);
	});

	it("caps open sessions per key and closes idle ones", async () => {
		await start({ maxSessionsPerKey: 2, idleMs: 150 });
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		expect((await initialize(key)).res.status).toBe(200);
		const second = await initialize(key);
		expect(second.res.status).toBe(200);
		const third = await initialize(key);
		expect(third.res.status).toBe(429);
		expect(await third.res.json()).toMatchObject({
			error: { code: "RATE_LIMITED" },
		});

		await new Promise((r) => setTimeout(r, 300));
		const idle = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{
				authorization: `Bearer ${key}`,
				"mcp-session-id": second.sessionId as string,
			},
		);
		expect(idle.status).toBe(404);
		expect((await initialize(key)).res.status).toBe(200);
	});

	it("needs the read scope", async () => {
		await start();
		const { key } = await createKey(db.pool, "ws_a", ["sync"]);
		const { res } = await initialize(key);
		expect(res.status).toBe(403);
	});

	it("reads allowed origins from HUB_MCP_ORIGINS and refuses anything that isn't an origin", () => {
		const env = (origins?: string) => ({
			DATABASE_URL: "postgres://u:p@localhost:5432/db",
			HUB_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString("base64")}`,
			...(origins === undefined ? {} : { HUB_MCP_ORIGINS: origins }),
		});
		expect(loadConfig(env()).mcpOrigins).toEqual([]);
		expect(
			loadConfig(env("http://localhost:6274, https://a.example.test"))
				.mcpOrigins,
		).toEqual(["http://localhost:6274", "https://a.example.test"]);
		for (const bad of ["https://a.example.test/path", "not a url", "*"]) {
			expect(() => loadConfig(env(bad)), bad).toThrow(/HUB_MCP_ORIGINS/);
		}
	});

	it("is only served when MCP is enabled", async () => {
		app = buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
		});
		const res = await app.inject({
			method: "POST",
			url: "/mcp",
			payload: INITIALIZE,
		});
		expect(res.statusCode).toBe(404);
	});
});
