import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Scope } from "../../src/api/keys.js";
import { migrate } from "../../src/db/migrate.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { toolJson } from "../helpers/mcp.js";

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

describe("p7 rate-limited sync_now MCP tool", () => {
	let db: TestDb;
	let queued: { id: string; kind: string }[];

	async function connect(
		scopes: Scope[] = ["sync"],
		options: {
			enqueue?: false;
			fail?: boolean;
			/** Makes enqueueing slow, so simultaneous calls overlap. */
			delayMs?: number;
		} = {},
	) {
		const identity = {
			keyId: "key_test",
			workspaceId: "ws_a",
			scopes,
			prefix: "syncpfx1",
		};
		const server = createMcpServer({
			pool: db.pool,
			identity,
			enqueueSync:
				options.enqueue === false
					? undefined
					: async (source) => {
							if (options.fail) throw new Error("queue down");
							if (options.delayMs) {
								await new Promise((r) => setTimeout(r, options.delayMs));
							}
							queued.push(source);
							return `job-${queued.length}`;
						},
		});
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await server.connect(serverSide);
		const client = new Client({ name: "test-client", version: "1.0.0" });
		await client.connect(clientSide);
		const call = async (args: Record<string, unknown>) => {
			const result = (await client.callTool({
				name: "sync_now",
				arguments: args,
			})) as ToolResult;
			return {
				isError: result.isError === true,
				body: toolJson(result),
			};
		};
		return { client, call, close: () => client.close() };
	}

	async function auditRows() {
		const { rows } = await db.pool.query(
			`SELECT workspace_id, actor, action, target, result FROM audit_log
			 WHERE action = 'sync.requested' ORDER BY id`,
		);
		return rows;
	}

	// An earlier successful request, `minutesAgo` minutes back.
	async function pastRequest(sourceId: string, minutesAgo: number) {
		await db.pool.query(
			`INSERT INTO audit_log (workspace_id, actor, action, target, result, at)
			 VALUES ('ws_a', 'restpfx1', 'sync.requested', $1, 'ok',
			         now() - make_interval(mins => $2))`,
			[sourceId, minutesAgo],
		);
	}

	beforeAll(async () => {
		db = await createTestDb("mcpsync");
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
			 ('src_gh', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub"]}'),
			 ('src_crawl', 'ws_a', 'crawl', 'healthy', '{}'),
			 ('src_cal', 'ws_a', 'gcal', 'needs_reconnect', '{"account":"primary"}'),
			 ('src_b', 'ws_b', 'github', 'healthy', '{"account":"other","repos":["x/y"]}')`,
		);
	});

	it("is listed as a write tool that reaches outside services", async () => {
		const { client, close } = await connect();
		try {
			const { tools } = await client.listTools();
			const tool = tools.find((t) => t.name === "sync_now");
			expect(tool?.description).toMatch(/5 minutes/);
			expect(tool?.annotations).toMatchObject({
				readOnlyHint: false,
				destructiveHint: false,
				openWorldHint: true,
			});
			expect(tool?.inputSchema).toMatchObject({ required: ["source_id"] });
		} finally {
			await close();
		}
	});

	it("queues a sync, answers with the job id, and audits it", async () => {
		const { call, close } = await connect();
		try {
			const { isError, body } = await call({ source_id: "src_gh" });
			expect(isError).toBe(false);
			expect(body).toEqual({ queued: true, job_id: "job-1" });
			expect(queued).toEqual([{ id: "src_gh", kind: "github" }]);
			expect(await auditRows()).toEqual([
				{
					workspace_id: "ws_a",
					actor: "syncpfx1",
					action: "sync.requested",
					target: "src_gh",
					result: "ok",
				},
			]);
		} finally {
			await close();
		}
	});

	it("refuses a key without the sync scope, without queueing or auditing", async () => {
		const { call, close } = await connect(["read"]);
		try {
			const { isError, body } = await call({ source_id: "src_gh" });
			expect(isError).toBe(true);
			expect(body.code).toBe("FORBIDDEN");
			expect(queued).toEqual([]);
			expect(await auditRows()).toEqual([]);
		} finally {
			await close();
		}
	});

	it("a second call for the same source inside 5 minutes is RATE_LIMITED, and audited", async () => {
		const { call, close } = await connect();
		try {
			await call({ source_id: "src_gh" });
			const second = await call({ source_id: "src_gh" });
			expect(second.isError).toBe(true);
			expect(second.body.code).toBe("RATE_LIMITED");
			expect(second.body.retry_after_seconds).toBeGreaterThan(290);
			expect(second.body.retry_after_seconds).toBeLessThanOrEqual(300);
			expect(queued).toHaveLength(1);
			expect((await auditRows()).map((r) => r.result)).toEqual([
				"ok",
				"rate_limited",
			]);

			// The limit is per source.
			const other = await call({ source_id: "src_crawl" });
			expect(other.body).toEqual({ queued: true, job_id: "job-2" });
			expect(queued[1]).toEqual({ id: "src_crawl", kind: "crawl" });
		} finally {
			await close();
		}
	});

	it("counts any recent request for the source (REST too) and frees up after 5 minutes", async () => {
		const { call, close } = await connect();
		try {
			await pastRequest("src_gh", 4);
			const limited = await call({ source_id: "src_gh" });
			expect(limited.body.code).toBe("RATE_LIMITED");
			expect(limited.body.retry_after_seconds).toBeGreaterThan(50);
			expect(limited.body.retry_after_seconds).toBeLessThanOrEqual(60);

			await pastRequest("src_crawl", 6);
			const free = await call({ source_id: "src_crawl" });
			expect(free.isError).toBe(false);
		} finally {
			await close();
		}
	});

	it("refused attempts don't restart the wait", async () => {
		const { call, close } = await connect();
		try {
			await pastRequest("src_gh", 4);
			await db.pool.query(
				`INSERT INTO audit_log (workspace_id, actor, action, target, result, at)
				 VALUES ('ws_a', 'syncpfx1', 'sync.requested', 'src_gh', 'rate_limited',
				         now() - interval '30 seconds')`,
			);
			const { body } = await call({ source_id: "src_gh" });
			expect(body.code).toBe("RATE_LIMITED");
			// Counted from the successful request 4 minutes ago, not the refusal.
			expect(body.retry_after_seconds).toBeLessThanOrEqual(60);
		} finally {
			await close();
		}
	});

	it("lets exactly one of several simultaneous calls through", async () => {
		const { call, close } = await connect(["sync"], { delayMs: 100 });
		try {
			const results = await Promise.all(
				Array.from({ length: 6 }, () => call({ source_id: "src_gh" })),
			);
			expect(results.filter((r) => !r.isError)).toHaveLength(1);
			expect(
				results.filter((r) => r.body.code === "RATE_LIMITED"),
			).toHaveLength(5);
			expect(queued).toHaveLength(1);
		} finally {
			await close();
		}
	});

	it("a source that needs reconnecting is a CONFLICT, audited as refused", async () => {
		const { call, close } = await connect();
		try {
			const { isError, body } = await call({ source_id: "src_cal" });
			expect(isError).toBe(true);
			expect(body.code).toBe("CONFLICT");
			expect(queued).toEqual([]);
			expect((await auditRows()).map((r) => r.result)).toEqual(["refused"]);
		} finally {
			await close();
		}
	});

	it("another workspace's source and an unknown one are NOT_FOUND, with nothing queued", async () => {
		const { call, close } = await connect();
		try {
			for (const id of ["src_b", "src_missing"]) {
				const { isError, body } = await call({ source_id: id });
				expect(isError, id).toBe(true);
				expect(body, id).toEqual({ code: "NOT_FOUND", message: "not found" });
			}
			expect(queued).toEqual([]);
			expect(await auditRows()).toEqual([]);
		} finally {
			await close();
		}
	});

	it("invalid input is a VALIDATION_ERROR", async () => {
		const { call, close } = await connect();
		try {
			for (const args of [{}, { source_id: "" }, { source_id: 7 }]) {
				const { body } = await call(args);
				expect(body.code, JSON.stringify(args)).toBe("VALIDATION_ERROR");
			}
		} finally {
			await close();
		}
	});

	it("without a queue it is UNAVAILABLE; a failed enqueue leaves no 'ok' audit row", async () => {
		const none = await connect(["sync"], { enqueue: false });
		try {
			expect((await none.call({ source_id: "src_gh" })).body.code).toBe(
				"UNAVAILABLE",
			);
		} finally {
			await none.close();
		}
		const failing = await connect(["sync"], { fail: true });
		try {
			const { isError, body } = await failing.call({ source_id: "src_gh" });
			expect(isError).toBe(true);
			expect(body).toEqual({
				code: "INTERNAL_ERROR",
				message: "internal error",
			});
			expect(await auditRows()).toEqual([]);
		} finally {
			await failing.close();
		}
		// The failed attempt doesn't count against the limit.
		const ok = await connect();
		try {
			expect((await ok.call({ source_id: "src_gh" })).isError).toBe(false);
		} finally {
			await ok.close();
		}
	});
});
