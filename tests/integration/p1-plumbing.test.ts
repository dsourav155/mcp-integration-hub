import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

async function pgError(
	promise: Promise<unknown>,
): Promise<{ code?: string; message?: string } | undefined> {
	try {
		await promise;
	} catch (err) {
		return err as { code?: string; message?: string };
	}
	return undefined;
}

async function count(db: TestDb, table: string): Promise<string | undefined> {
	const { rows } = await db.pool.query<{ n: string }>(
		`SELECT count(*) AS n FROM ${table}`,
	);
	return rows[0]?.n;
}

describe("p1 inbox, outbox, cursor, credential and audit tables", () => {
	let db: TestDb;

	beforeAll(async () => {
		db = await createTestDb("plumbing");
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
			"INSERT INTO sources (id, workspace_id, kind) VALUES ('src_1', 'ws_a', 'github')",
		);
	});

	describe("inbox", () => {
		const deliver = (provider: string, deliveryId: string) =>
			db.pool.query(
				"INSERT INTO inbox (provider, delivery_id, headers, body) VALUES ($1, $2, $3, $4)",
				[provider, deliveryId, {}, Buffer.from("{}")],
			);

		it("rejects the same delivery twice", async () => {
			await deliver("github", "d-1");
			expect((await pgError(deliver("github", "d-1")))?.code).toBe("23505");
			expect(await count(db, "inbox")).toBe("1");
		});

		it("accepts the same delivery id from another provider", async () => {
			await deliver("github", "d-1");
			await deliver("other", "d-1");
			expect(await count(db, "inbox")).toBe("2");
		});
	});

	describe("audit_log", () => {
		beforeEach(async () => {
			await db.pool.query(
				`INSERT INTO audit_log (workspace_id, actor, action, target, result, request_id)
				 VALUES ('ws_a', 'owner', 'key.created', 'key_1', 'ok', 'req_1')`,
			);
		});

		it("rejects UPDATE", async () => {
			const err = await pgError(
				db.pool.query("UPDATE audit_log SET result = 'changed'"),
			);
			expect(err?.message).toMatch(/append-only/);
			const { rows } = await db.pool.query<{ result: string }>(
				"SELECT result FROM audit_log",
			);
			expect(rows[0]?.result).toBe("ok");
		});

		it("rejects DELETE", async () => {
			const err = await pgError(db.pool.query("DELETE FROM audit_log"));
			expect(err?.message).toMatch(/append-only/);
			expect(await count(db, "audit_log")).toBe("1");
		});

		it("keeps audit rows when their workspace is deleted", async () => {
			await db.pool.query("DELETE FROM workspaces WHERE id = 'ws_a'");
			expect(await count(db, "audit_log")).toBe("1");
		});
	});

	describe("per-source state", () => {
		beforeEach(async () => {
			await db.pool.query(
				"INSERT INTO credentials (source_id, kid, nonce, ciphertext, tag) VALUES ('src_1', 'k1', $1, $2, $3)",
				[Buffer.alloc(12), Buffer.from("x"), Buffer.alloc(16)],
			);
			await db.pool.query(
				"INSERT INTO sync_cursors (source_id, cursor) VALUES ('src_1', $1)",
				[{ since: "2026-01-01T00:00:00Z" }],
			);
			await db.pool.query(
				"INSERT INTO crawl_pages (source_id, url) VALUES ('src_1', 'https://example.com/feed')",
			);
		});

		it("rejects a credential with a wrong-sized nonce or tag", async () => {
			await db.pool.query("DELETE FROM credentials");
			const insert = (nonce: number, tag: number) =>
				db.pool.query(
					"INSERT INTO credentials (source_id, kid, nonce, ciphertext, tag) VALUES ('src_1', 'k1', $1, $2, $3)",
					[Buffer.alloc(nonce), Buffer.from("x"), Buffer.alloc(tag)],
				);
			expect((await pgError(insert(8, 16)))?.code).toBe("23514");
			expect((await pgError(insert(12, 8)))?.code).toBe("23514");
		});

		it("deletes credentials, cursors and crawl state with the source", async () => {
			await db.pool.query("DELETE FROM sources WHERE id = 'src_1'");
			expect(await count(db, "credentials")).toBe("0");
			expect(await count(db, "sync_cursors")).toBe("0");
			expect(await count(db, "crawl_pages")).toBe("0");
		});
	});

	it("deletes outbox rows and OAuth states with the workspace", async () => {
		await db.pool.query(
			"INSERT INTO outbox (workspace_id, topic, payload) VALUES ('ws_a', 'item.changed', $1)",
			[{ item_id: "it_1" }],
		);
		await db.pool.query(
			"INSERT INTO oauth_states (state, workspace_id, code_verifier_enc, expires_at) VALUES ('st_1', 'ws_a', $1, now() + interval '10 minutes')",
			[Buffer.from("x")],
		);
		await db.pool.query("DELETE FROM workspaces WHERE id = 'ws_a'");
		expect(await count(db, "outbox")).toBe("0");
		expect(await count(db, "oauth_states")).toBe("0");
	});

	it("has partial indexes for pending outbox and inbox rows", async () => {
		const { rows } = await db.pool.query<{ indexname: string }>(
			"SELECT indexname FROM pg_indexes WHERE indexdef LIKE '%WHERE%IS NULL%' ORDER BY indexname",
		);
		expect(rows.map((r) => r.indexname)).toEqual([
			"inbox_unprocessed_idx",
			"outbox_undelivered_idx",
		]);
	});
});
