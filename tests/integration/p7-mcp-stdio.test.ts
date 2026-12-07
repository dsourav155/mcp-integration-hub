import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKey, revokeKey } from "../../src/api/keys.js";
import { loadConfig } from "../../src/config.js";
import { migrate } from "../../src/db/migrate.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { openMcpSession } from "../../src/mcp/stdio.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const KEY = randomBytes(32);

describe("p7 MCP server over stdio with list_sources", () => {
	let db: TestDb;
	const env = (mcpKey?: string) => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
		...(mcpKey === undefined ? {} : { HUB_MCP_KEY: mcpKey }),
	});

	// Connects an SDK client to a server built for the given key.
	async function connect(key: string) {
		const session = await openMcpSession(env(key));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await session.server.connect(serverSide);
		const client = new Client({ name: "test-client", version: "1.0.0" });
		await client.connect(clientSide);
		return {
			client,
			close: async () => {
				await client.close();
				await session.close();
			},
		};
	}

	const json = (result: unknown) =>
		JSON.parse(
			(result as { content: { type: string; text: string }[] }).content[0]
				?.text ?? "null",
		);

	beforeAll(async () => {
		db = await createTestDb("mcpstdio");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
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

	it("lists its tools and returns the key's workspace's sources", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const { client, close } = await connect(key);
		try {
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name)).toContain("list_sources");
			const tool = tools.find((t) => t.name === "list_sources");
			expect(tool?.description).toMatch(/sources/i);
			expect(tool?.annotations?.readOnlyHint).toBe(true);

			const result = await client.callTool({
				name: "list_sources",
				arguments: {},
			});
			expect(result.isError).toBeFalsy();
			expect(json(result)).toEqual([
				{
					id: "src_a",
					kind: "github",
					status: "healthy",
					last_error: null,
					last_synced_at: null,
				},
			]);
		} finally {
			await close();
		}
	});

	it("binds the workspace at start: another workspace's key sees only its own", async () => {
		const { key } = await createKey(db.pool, "ws_b", ["read"]);
		const { client, close } = await connect(key);
		try {
			const result = await client.callTool({
				name: "list_sources",
				arguments: {},
			});
			expect(json(result).map((s: { id: string }) => s.id)).toEqual(["src_b"]);
		} finally {
			await close();
		}
	});

	it("refuses to start without a valid key, with a clear message and no secret in it", async () => {
		const revoked = await createKey(db.pool, "ws_a", ["read"]);
		await revokeKey(db.pool, revoked.prefix);
		for (const [name, key] of [
			["missing", undefined],
			["malformed", "not-a-key"],
			["unknown", `hub_ZZZZZZZZ_${"a".repeat(32)}`],
			["revoked", revoked.key],
		] as const) {
			const err = await openMcpSession(env(key)).catch((e: Error) => e);
			expect(err, name).toBeInstanceOf(Error);
			expect((err as Error).message, name).toMatch(/HUB_MCP_KEY/);
			expect((err as Error).message, name).not.toContain(revoked.key.slice(13));
		}
	});

	it("refuses a tool call that the key's scopes don't allow", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["sync"]);
		const { client, close } = await connect(key);
		try {
			const result = await client.callTool({
				name: "list_sources",
				arguments: {},
			});
			expect(result.isError).toBe(true);
			expect(json(result)).toMatchObject({ code: "FORBIDDEN" });
		} finally {
			await close();
		}
	});

	it("with a sync key, sync_now puts a real job on the queue", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read", "sync"]);
		const { client, close } = await connect(key);
		try {
			const result = await client.callTool({
				name: "sync_now",
				arguments: { source_id: "src_a" },
			});
			expect(result.isError).toBeFalsy();
			const body = json(result);
			expect(body).toMatchObject({ queued: true });
			const { rows } = await db.pool.query(
				"SELECT name, data FROM pgboss.job WHERE id = $1",
				[body.job_id],
			);
			expect(rows).toEqual([
				{ name: "sync.github", data: { sourceId: "src_a", reason: "mcp" } },
			]);
		} finally {
			await close();
		}
	});

	it("a read-only key opens no queue connection", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const session = await openMcpSession(env(key));
		try {
			expect(session.queueOpen).toBe(false);
		} finally {
			await session.close();
		}
	});

	it("keeps the key out of the config's printable form", () => {
		const config = loadConfig(env(`hub_AAAAAAAA_${"b".repeat(32)}`));
		expect(JSON.stringify(config)).not.toContain("b".repeat(32));
		expect(config.secrets.mcpKey()).toBe(`hub_AAAAAAAA_${"b".repeat(32)}`);
	});

	it("creates a server only for an authenticated identity", () => {
		expect(() =>
			createMcpServer({
				pool: db.pool,
				identity: null as never,
			}),
		).toThrow(/identity/);
	});
});
