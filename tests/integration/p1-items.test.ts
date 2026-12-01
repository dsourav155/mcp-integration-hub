import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

async function pgError(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise;
	} catch (err) {
		return (err as { code?: string }).code;
	}
	return undefined;
}

describe("p1 items and change log", () => {
	let db: TestDb;

	function insertItem(
		id: string,
		naturalKey: string,
		fields: { source?: string; title?: string; body?: string } = {},
	) {
		return db.pool.query(
			`INSERT INTO items (id, workspace_id, source_id, kind, natural_key, title, body, updated_at, content_hash)
			 VALUES ($1, 'ws_a', $2, 'issue', $3, $4, $5, now(), $6)`,
			[
				id,
				fields.source ?? "src_gh",
				naturalKey,
				fields.title ?? null,
				fields.body ?? null,
				Buffer.alloc(32),
			],
		);
	}

	beforeAll(async () => {
		db = await createTestDb("items");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, settings)
			 VALUES ('src_gh', 'ws_a', 'github', '{"account":"a"}'),
			        ('src_gh2', 'ws_a', 'github', '{"account":"b"}')`,
		);
	});

	it("rejects a second item with the same natural key in one source", async () => {
		await insertItem("it_1", "issue#1");
		expect(await pgError(insertItem("it_2", "issue#1"))).toBe("23505");
	});

	it("allows the same natural key in another source", async () => {
		await insertItem("it_1", "issue#1");
		await insertItem("it_2", "issue#1", { source: "src_gh2" });
		const { rows } = await db.pool.query<{ n: string }>(
			"SELECT count(*) AS n FROM items",
		);
		expect(rows[0]?.n).toBe("2");
	});

	it("ranks a match in the title above a match in the body", async () => {
		await insertItem("it_title", "issue#1", {
			title: "Postgres connection leak",
			body: "Seen after deploy.",
		});
		await insertItem("it_body", "issue#2", {
			title: "Slow startup",
			body: "The postgres pool waits on boot.",
		});
		const { rows } = await db.pool.query<{ id: string }>(
			`SELECT id FROM items
			 WHERE tsv @@ plainto_tsquery('english', $1)
			 ORDER BY ts_rank(tsv, plainto_tsquery('english', $1)) DESC`,
			["postgres"],
		);
		expect(rows.map((r) => r.id)).toEqual(["it_title", "it_body"]);
	});

	it("rejects an unknown change type", async () => {
		await insertItem("it_1", "issue#1");
		expect(
			await pgError(
				db.pool.query(
					"INSERT INTO item_changes (workspace_id, item_id, change) VALUES ('ws_a', 'it_1', 'touched')",
				),
			),
		).toBe("23514");
	});

	it("deletes a source's items and their changes with the source", async () => {
		await insertItem("it_1", "issue#1");
		await db.pool.query(
			"INSERT INTO item_changes (workspace_id, item_id, change) VALUES ('ws_a', 'it_1', 'created')",
		);
		await db.pool.query("DELETE FROM sources WHERE id = 'src_gh'");
		const { rows } = await db.pool.query<{ items: string; changes: string }>(
			`SELECT (SELECT count(*) FROM items) AS items,
			        (SELECT count(*) FROM item_changes) AS changes`,
		);
		expect(rows[0]).toEqual({ items: "0", changes: "0" });
	});

	it("has the search and feed indexes", async () => {
		const { rows } = await db.pool.query<{ indexname: string }>(
			"SELECT indexname FROM pg_indexes WHERE tablename IN ('items', 'item_changes') ORDER BY indexname",
		);
		expect(rows.map((r) => r.indexname)).toEqual(
			expect.arrayContaining([
				"items_tsv_idx",
				"items_workspace_updated_idx",
				"item_changes_workspace_at_idx",
			]),
		);
	});
});
