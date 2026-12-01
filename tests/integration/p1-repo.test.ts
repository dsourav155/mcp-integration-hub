import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { forWorkspace, type WorkspaceRepo } from "../../src/db/repo.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

// Workspaces A and B each get one source with two items, one of them deleted.
// Every repo function is checked from A's handle: it must see A's rows and
// never B's, and a B id must look exactly like an id that does not exist.
describe("p1 workspace-scoped repository", () => {
	let db: TestDb;
	let a: WorkspaceRepo;

	beforeAll(async () => {
		db = await createTestDb("repo");
		await migrate(db.url, "up");
		for (const ws of ["a", "b"]) {
			await db.pool.query("INSERT INTO workspaces (id, name) VALUES ($1, $2)", [
				`ws_${ws}`,
				ws.toUpperCase(),
			]);
			await db.pool.query(
				"INSERT INTO sources (id, workspace_id, kind, settings) VALUES ($1, $2, 'github', $3)",
				[`src_${ws}`, `ws_${ws}`, { account: ws }],
			);
			for (const [n, deleted] of [
				[1, false],
				[2, true],
			] as const) {
				await db.pool.query(
					`INSERT INTO items (id, workspace_id, source_id, kind, natural_key, title, body, updated_at, content_hash, deleted_at)
					 VALUES ($1, $2, $3, 'issue', $4, $5, 'body', now() - $6::interval, $7, $8)`,
					[
						`it_${ws}${n}`,
						`ws_${ws}`,
						`src_${ws}`,
						`issue#${n}`,
						`Issue ${n} in ${ws}`,
						`${n} minutes`,
						Buffer.alloc(32),
						deleted ? new Date() : null,
					],
				);
			}
		}
		a = forWorkspace(db.pool, "ws_a");
	});

	afterAll(async () => {
		await db?.drop();
	});

	describe("listSources", () => {
		it("returns only the workspace's sources", async () => {
			const sources = await a.listSources();
			expect(sources.map((s) => s.id)).toEqual(["src_a"]);
			expect(sources[0]).toMatchObject({
				kind: "github",
				status: "new",
				lastError: null,
			});
		});
	});

	describe("getSource", () => {
		it("returns the workspace's own source", async () => {
			expect((await a.getSource("src_a"))?.id).toBe("src_a");
		});

		it("returns null for another workspace's source", async () => {
			expect(await a.getSource("src_b")).toBeNull();
		});

		it("returns null for an unknown id", async () => {
			expect(await a.getSource("src_missing")).toBeNull();
		});
	});

	describe("listItems", () => {
		it("returns only the workspace's live items, newest first", async () => {
			const items = await a.listItems();
			expect(items.map((i) => i.id)).toEqual(["it_a1"]);
		});

		it("returns nothing when filtered to another workspace's source", async () => {
			expect(await a.listItems({ sourceId: "src_b" })).toEqual([]);
		});

		it("filters by kind and respects the limit", async () => {
			expect(await a.listItems({ kind: "event" })).toEqual([]);
			expect(await a.listItems({ kind: "issue", limit: 1 })).toHaveLength(1);
		});
	});

	describe("getItem", () => {
		it("returns the workspace's own item without internal columns", async () => {
			const item = await a.getItem("it_a1");
			expect(item).toMatchObject({
				id: "it_a1",
				sourceId: "src_a",
				naturalKey: "issue#1",
				title: "Issue 1 in a",
			});
			expect(item).not.toHaveProperty("raw");
			expect(item).not.toHaveProperty("contentHash");
		});

		it("returns null for another workspace's item", async () => {
			expect(await a.getItem("it_b1")).toBeNull();
		});

		it("returns null for a deleted item", async () => {
			expect(await a.getItem("it_a2")).toBeNull();
		});

		it("returns null for an unknown id", async () => {
			expect(await a.getItem("it_missing")).toBeNull();
		});
	});
});
