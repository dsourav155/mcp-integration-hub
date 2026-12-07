import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Scope } from "../../src/api/keys.js";
import { upsertItems } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { toolJson } from "../helpers/mcp.js";

// 3 bytes per "€", so a 9,000-character body is 27,000 bytes.
const LONG_BODY = "€".repeat(9000);
const BODY_CAP = 8 * 1024;

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

describe("p7 search, get and recent-changes MCP tools", () => {
	let db: TestDb;
	const ids: Record<string, string> = {};

	async function connect(workspaceId: string, scopes: Scope[] = ["read"]) {
		const identity = {
			keyId: "key_test",
			workspaceId,
			scopes,
			prefix: "testpfx1",
		};
		const server = createMcpServer({ pool: db.pool, identity });
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await server.connect(serverSide);
		const client = new Client({ name: "test-client", version: "1.0.0" });
		await client.connect(clientSide);
		const call = async (name: string, args: Record<string, unknown>) => {
			const result = (await client.callTool({
				name,
				arguments: args,
			})) as ToolResult;
			return {
				isError: result.isError === true,
				body: toolJson(result),
			};
		};
		return { client, call, close: () => client.close() };
	}

	beforeAll(async () => {
		db = await createTestDb("mcpread");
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
		const t = (m: number) => new Date(Date.UTC(2026, 11, 1, 12, m));
		await upsertItems(db.pool, "ws_a", "src_a", [
			{
				naturalKey: "octo/hub#1",
				kind: "issue",
				title: "Webhook retries are flaky",
				body: "The webhook retry loop gives up too early.",
				url: "https://github.com/octo/hub/issues/1",
				author: "octo",
				updatedAt: t(1),
			},
		]);
		await upsertItems(db.pool, "ws_a", "src_a", [
			{
				naturalKey: "octo/hub#2",
				kind: "issue",
				title: "Long design notes",
				body: LONG_BODY,
				updatedAt: t(2),
			},
		]);
		await upsertItems(db.pool, "ws_b", "src_b", [
			{
				naturalKey: "x/y#1",
				kind: "issue",
				title: "Webhook secret rotation",
				body: "Another tenant's webhook item.",
				updatedAt: t(3),
			},
		]);
		const { rows } = await db.pool.query<{ id: string; natural_key: string }>(
			"SELECT id, natural_key FROM items",
		);
		for (const r of rows) ids[r.natural_key] = r.id;
		// Spread the change times so the order is deterministic.
		await db.pool.query(
			`UPDATE item_changes c SET at = i.updated_at
			 FROM items i WHERE i.id = c.item_id`,
		);
	});

	it("lists every read tool with its published input constraints", async () => {
		const { client, close } = await connect("ws_a");
		try {
			const { tools } = await client.listTools();
			const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
			for (const name of [
				"list_sources",
				"search_items",
				"get_item",
				"recent_changes",
			]) {
				expect(byName[name], name).toBeDefined();
				expect(byName[name]?.annotations?.readOnlyHint, name).toBe(true);
				expect(byName[name]?.description, name).toBeTruthy();
			}
			const search = byName.search_items?.inputSchema as {
				properties: Record<string, Record<string, unknown>>;
				required?: string[];
			};
			expect(search.required).toEqual(["query"]);
			expect(search.properties.query).toMatchObject({
				minLength: 1,
				maxLength: 200,
			});
			expect(search.properties.limit).toMatchObject({
				minimum: 1,
				maximum: 20,
			});
			const changes = byName.recent_changes?.inputSchema as {
				properties: Record<string, Record<string, unknown>>;
			};
			expect(changes.properties.limit).toMatchObject({
				minimum: 1,
				maximum: 50,
			});
		} finally {
			await close();
		}
	});

	it("search_items: ranked results from the key's workspace only", async () => {
		const { call, close } = await connect("ws_a");
		try {
			const { isError, body } = await call("search_items", {
				query: "webhook",
			});
			expect(isError).toBe(false);
			expect(body.results).toHaveLength(1);
			expect(body.results[0]).toEqual({
				id: ids["octo/hub#1"],
				title: "Webhook retries are flaky",
				url: "https://github.com/octo/hub/issues/1",
				snippet: expect.stringContaining("«webhook»"),
			});
		} finally {
			await close();
		}
	});

	it("get_item: the item with its body, capped at 8 KB on a character boundary", async () => {
		const { call, close } = await connect("ws_a");
		try {
			const short = await call("get_item", { id: ids["octo/hub#1"] });
			expect(short.isError).toBe(false);
			expect(short.body).toEqual({
				id: ids["octo/hub#1"],
				source_id: "src_a",
				kind: "issue",
				title: "Webhook retries are flaky",
				body: "The webhook retry loop gives up too early.",
				body_truncated: false,
				url: "https://github.com/octo/hub/issues/1",
				author: "octo",
				occurred_at: null,
				updated_at: "2026-12-01T12:01:00.000Z",
			});

			const long = await call("get_item", { id: ids["octo/hub#2"] });
			expect(long.body.body_truncated).toBe(true);
			const bytes = Buffer.byteLength(long.body.body, "utf8");
			expect(bytes).toBeLessThanOrEqual(BODY_CAP);
			expect(bytes).toBeGreaterThan(BODY_CAP - 3);
			expect(long.body.body).not.toContain("�");
			expect(long.body.body).toBe("€".repeat(Math.floor(BODY_CAP / 3)));
		} finally {
			await close();
		}
	});

	it("get_item: another workspace's id and an unknown id are both NOT_FOUND", async () => {
		const { call, close } = await connect("ws_a");
		try {
			for (const id of [ids["x/y#1"], "it_missing"]) {
				const { isError, body } = await call("get_item", { id });
				expect(isError, id).toBe(true);
				expect(body, id).toEqual({ code: "NOT_FOUND", message: "not found" });
			}
		} finally {
			await close();
		}
	});

	it("recent_changes: newest first, with titles, from the key's workspace only", async () => {
		const { call, close } = await connect("ws_a");
		try {
			const all = await call("recent_changes", {});
			expect(all.isError).toBe(false);
			expect(all.body).toEqual({
				changes: [
					{
						item_id: ids["octo/hub#2"],
						title: "Long design notes",
						change: "created",
						at: "2026-12-01T12:02:00.000Z",
					},
					{
						item_id: ids["octo/hub#1"],
						title: "Webhook retries are flaky",
						change: "created",
						at: "2026-12-01T12:01:00.000Z",
					},
				],
				more: false,
			});

			const limited = await call("recent_changes", { limit: 1 });
			expect(
				limited.body.changes.map((c: { title: string }) => c.title),
			).toEqual(["Long design notes"]);
			expect(limited.body.more).toBe(true);

			const since = await call("recent_changes", {
				since: "2026-12-01T12:01:30Z",
			});
			expect(since.body.changes.map((c: { title: string }) => c.title)).toEqual(
				["Long design notes"],
			);
		} finally {
			await close();
		}
	});

	it("invalid input is an isError VALIDATION_ERROR naming the field", async () => {
		const { call, close } = await connect("ws_a");
		try {
			for (const [tool, args, path] of [
				["search_items", { query: "" }, "query"],
				["search_items", { query: "x".repeat(201) }, "query"],
				["search_items", { query: "x", limit: 21 }, "limit"],
				["search_items", {}, "query"],
				["get_item", {}, "id"],
				["get_item", { id: 42 }, "id"],
				["recent_changes", { since: "yesterday" }, "since"],
				["recent_changes", { limit: 0 }, "limit"],
				["recent_changes", { limit: 51 }, "limit"],
			] as const) {
				const name = `${tool} ${JSON.stringify(args).slice(0, 40)}`;
				const { isError, body } = await call(tool, args);
				expect(isError, name).toBe(true);
				expect(body.code, name).toBe("VALIDATION_ERROR");
				expect(body.details, name).toEqual(
					expect.arrayContaining([expect.objectContaining({ path })]),
				);
			}
		} finally {
			await close();
		}
	});

	it("every read tool needs the read scope", async () => {
		const { call, close } = await connect("ws_a", ["sync"]);
		try {
			for (const [tool, args] of [
				["search_items", { query: "webhook" }],
				["get_item", { id: ids["octo/hub#1"] }],
				["recent_changes", {}],
			] as const) {
				const { isError, body } = await call(tool, args);
				expect(isError, tool).toBe(true);
				expect(body.code, tool).toBe("FORBIDDEN");
			}
		} finally {
			await close();
		}
	});

	it("an unknown tool is a protocol error, not a tool result", async () => {
		const { client, close } = await connect("ws_a");
		try {
			await expect(
				client.callTool({ name: "drop_tables", arguments: {} }),
			).rejects.toThrow(/drop_tables/);
		} finally {
			await close();
		}
	});
});
