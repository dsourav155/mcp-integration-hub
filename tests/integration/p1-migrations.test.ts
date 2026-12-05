import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const TABLES = [
	"api_keys",
	"audit_log",
	"connect_tokens",
	"crawl_pages",
	"credentials",
	"inbox",
	"item_changes",
	"items",
	"oauth_states",
	"outbox",
	"sources",
	"sync_cursors",
	"workspaces",
];

async function tables(db: TestDb): Promise<string[]> {
	const { rows } = await db.pool.query<{ tablename: string }>(
		"SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pgmigrations' ORDER BY tablename",
	);
	return rows.map((r) => r.tablename);
}

async function pgError(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise;
	} catch (err) {
		return (err as { code?: string }).code;
	}
	return undefined;
}

describe("p1 migrations", () => {
	let db: TestDb;

	beforeAll(async () => {
		db = await createTestDb("migrations");
	});

	afterAll(async () => {
		await db?.drop();
	});

	it("runs up, down and up again cleanly", async () => {
		await migrate(db.url, "up");
		expect(await tables(db)).toEqual(TABLES);

		await migrate(db.url, "down");
		expect(await tables(db)).toEqual([]);

		await migrate(db.url, "up");
		expect(await tables(db)).toEqual(TABLES);
	});

	it("gives every table a created_at timestamp", async () => {
		const { rows } = await db.pool.query<{ table_name: string }>(
			`SELECT table_name FROM information_schema.columns
			 WHERE table_schema = 'public' AND column_name = 'created_at'
			   AND data_type = 'timestamp with time zone' AND is_nullable = 'NO'
			 ORDER BY table_name`,
		);
		expect(rows.map((r) => r.table_name)).toEqual(TABLES);
	});

	describe("constraints", () => {
		beforeAll(async () => {
			await db.truncate();
			await db.pool.query(
				"INSERT INTO workspaces (id, name) VALUES ($1, $2), ($3, $4)",
				["ws_a", "A", "ws_b", "B"],
			);
		});

		function insertSource(
			id: string,
			kind: string,
			status: string,
			account?: string,
		) {
			return db.pool.query(
				"INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES ($1, $2, $3, $4, $5)",
				[id, "ws_a", kind, status, account ? { account } : {}],
			);
		}

		it("accepts a valid source with status new by default", async () => {
			await db.pool.query(
				"INSERT INTO sources (id, workspace_id, kind) VALUES ($1, $2, $3)",
				["src_ok", "ws_a", "github"],
			);
			const { rows } = await db.pool.query<{ status: string }>(
				"SELECT status FROM sources WHERE id = $1",
				["src_ok"],
			);
			expect(rows[0]?.status).toBe("new");
		});

		it("rejects an unknown kind", async () => {
			expect(await pgError(insertSource("src_k", "gitlab", "new"))).toBe(
				"23514",
			);
		});

		it("rejects an unknown status", async () => {
			expect(await pgError(insertSource("src_s", "github", "broken"))).toBe(
				"23514",
			);
		});

		it("rejects a second source for the same workspace, kind and account", async () => {
			await insertSource("src_1", "gcal", "new", "me@example.com");
			expect(
				await pgError(insertSource("src_2", "gcal", "new", "me@example.com")),
			).toBe("23505");
		});

		it("rejects a second source of the same kind with no account", async () => {
			await insertSource("src_c1", "crawl", "new");
			expect(await pgError(insertSource("src_c2", "crawl", "new"))).toBe(
				"23505",
			);
		});

		it("rejects a source for a workspace that does not exist", async () => {
			expect(
				await pgError(
					db.pool.query(
						"INSERT INTO sources (id, workspace_id, kind) VALUES ($1, $2, $3)",
						["src_x", "ws_missing", "github"],
					),
				),
			).toBe("23503");
		});

		it("rejects a duplicate API key prefix", async () => {
			const insertKey = (id: string, ws: string) =>
				db.pool.query(
					"INSERT INTO api_keys (id, workspace_id, prefix, secret_hash, scopes) VALUES ($1, $2, $3, $4, $5)",
					[id, ws, "abcd1234", Buffer.alloc(32), ["read"]],
				);
			await insertKey("key_1", "ws_a");
			expect(await pgError(insertKey("key_2", "ws_b"))).toBe("23505");
		});
	});
});
