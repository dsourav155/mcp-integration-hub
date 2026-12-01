import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ItemInput, upsertItems } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

function issue(n: number, overrides: Partial<ItemInput> = {}): ItemInput {
	return {
		naturalKey: `issue#${n}`,
		kind: "issue",
		title: `Issue ${n}`,
		body: "Steps to reproduce.",
		url: `https://github.example.com/o/r/issues/${n}`,
		author: "octo",
		occurredAt: new Date("2026-01-01T00:00:00Z"),
		updatedAt: new Date("2026-01-02T00:00:00Z"),
		...overrides,
	};
}

describe("p1 idempotent item upsert", () => {
	let db: TestDb;

	async function inTx<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
		const tx = await db.pool.connect();
		try {
			await tx.query("BEGIN");
			const result = await fn(tx);
			await tx.query("COMMIT");
			return result;
		} catch (err) {
			await tx.query("ROLLBACK");
			throw err;
		} finally {
			tx.release();
		}
	}

	const upsert = (items: ItemInput[]) =>
		inTx((tx) => upsertItems(tx, "ws_a", "src_a", items));

	async function counts() {
		const { rows } = await db.pool.query<{
			items: number;
			changes: string[] | null;
			outbox: number;
		}>(
			`SELECT (SELECT count(*)::int FROM items) AS items,
			        (SELECT array_agg(change ORDER BY id) FROM item_changes) AS changes,
			        (SELECT count(*)::int FROM outbox) AS outbox`,
		);
		const r = rows[0];
		return { items: r?.items, changes: r?.changes ?? [], outbox: r?.outbox };
	}

	beforeAll(async () => {
		db = await createTestDb("upsert");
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
			"INSERT INTO sources (id, workspace_id, kind) VALUES ('src_a', 'ws_a', 'github')",
		);
	});

	it("stores the same item upserted 100 times once, with one created change", async () => {
		for (let i = 0; i < 100; i++) await upsert([issue(1)]);
		expect(await counts()).toEqual({
			items: 1,
			changes: ["created"],
			outbox: 1,
		});
	});

	it("keeps the last copy when one batch repeats a natural key", async () => {
		const result = await upsert([issue(1), issue(1, { title: "Renamed" })]);
		expect(result).toEqual({ created: 1, updated: 0, deleted: 0 });
		const { rows } = await db.pool.query("SELECT title FROM items");
		expect(rows).toEqual([{ title: "Renamed" }]);
	});

	it("records one updated change when the body changes", async () => {
		await upsert([issue(1)]);
		const result = await upsert([issue(1, { body: "New details." })]);
		expect(result).toEqual({ created: 0, updated: 1, deleted: 0 });
		expect(await counts()).toEqual({
			items: 1,
			changes: ["created", "updated"],
			outbox: 2,
		});
	});

	it("records nothing when only provider metadata changes", async () => {
		await upsert([issue(1)]);
		const result = await upsert([
			issue(1, { updatedAt: new Date("2026-02-01T00:00:00Z"), raw: { x: 1 } }),
		]);
		expect(result).toEqual({ created: 0, updated: 0, deleted: 0 });
		expect((await counts()).changes).toEqual(["created"]);
	});

	it("records a deleted change when deletedAt is set, and keeps the id", async () => {
		await upsert([issue(1)]);
		const before = await db.pool.query("SELECT id FROM items");
		const result = await upsert([issue(1, { deletedAt: new Date() })]);
		expect(result).toEqual({ created: 0, updated: 0, deleted: 1 });
		const after = await db.pool.query(
			"SELECT id, deleted_at IS NOT NULL AS deleted FROM items",
		);
		expect(after.rows).toEqual([{ id: before.rows[0].id, deleted: true }]);
		expect((await counts()).changes).toEqual(["created", "deleted"]);
	});

	it("writes items, changes and outbox in the caller's transaction", async () => {
		const items = Array.from({ length: 500 }, (_, n) => issue(n));
		await expect(
			inTx(async (tx) => {
				await upsertItems(tx, "ws_a", "src_a", items);
				throw new Error("crash before commit");
			}),
		).rejects.toThrow("crash before commit");
		expect(await counts()).toEqual({ items: 0, changes: [], outbox: 0 });

		const result = await upsert(items);
		expect(result).toEqual({ created: 500, updated: 0, deleted: 0 });
		const after = await counts();
		expect(after.items).toBe(500);
		expect(after.changes).toHaveLength(500);
		expect(after.outbox).toBe(500);
	});

	it("rejects a batch larger than 500", async () => {
		const items = Array.from({ length: 501 }, (_, n) => issue(n));
		await expect(upsert(items)).rejects.toThrow(/500/);
	});

	it("puts the item id and change in each outbox payload", async () => {
		await upsert([issue(1)]);
		const { rows } = await db.pool.query(
			"SELECT o.workspace_id, o.topic, o.payload, i.id AS item_id FROM outbox o, items i",
		);
		expect(rows).toEqual([
			{
				workspace_id: "ws_a",
				topic: "item.changed",
				payload: { item_id: rows[0].item_id, change: "created" },
				item_id: rows[0].item_id,
			},
		]);
	});
});
