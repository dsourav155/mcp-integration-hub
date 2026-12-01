import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runSync, safeErrorMessage } from "../../src/connectors/run.js";
import type { Connector } from "../../src/connectors/types.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import type { ItemInput } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { forWorkspace } from "../../src/db/repo.js";
import { PermanentError } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

type Cursor = { page: number };
const TOKEN = "ghp_realLookingSecretToken1234567890";
const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

const item = (n: number): ItemInput => ({
	naturalKey: `o/r#${n}`,
	kind: "issue",
	title: `Issue ${n}`,
	updatedAt: new Date("2026-01-01T00:00:00Z"),
});

function connector(sync: Connector<Cursor>["sync"]): Connector<Cursor> {
	return { kind: "github", sync };
}

describe("p2 connector runner", () => {
	let db: TestDb;
	const run = (c: Connector<Cursor>, sourceId = "src_a", ws = "ws_a") =>
		runSync({ pool: db.pool, cipher, workspaceId: ws, sourceId, connector: c });

	async function source(id = "src_a") {
		const { rows } = await db.pool.query(
			"SELECT status, last_error FROM sources WHERE id = $1",
			[id],
		);
		return rows[0] as { status: string; last_error: string | null };
	}

	async function cursor(id = "src_a") {
		const { rows } = await db.pool.query(
			"SELECT cursor FROM sync_cursors WHERE source_id = $1",
			[id],
		);
		return rows[0]?.cursor ?? null;
	}

	beforeAll(async () => {
		db = await createTestDb("connector");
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
			`INSERT INTO sources (id, workspace_id, kind, settings) VALUES
			 ('src_a', 'ws_a', 'github', '{"account":"a"}'),
			 ('src_b', 'ws_b', 'github', '{"account":"b"}')`,
		);
		await saveCredential(db.pool, cipher, "ws_a", "src_a", TOKEN);
	});

	it("stores each batch with its cursor and ends healthy", async () => {
		const result = await run(
			connector(async (_ctx, emit) => {
				await emit([item(1), item(2)], { page: 1 });
				await emit([item(3)], { page: 2 });
			}),
		);
		expect(result).toEqual({ created: 3, updated: 0, deleted: 0 });
		expect(await cursor()).toEqual({ page: 2 });
		expect(await source()).toEqual({ status: "healthy", last_error: null });
	});

	it("hands the connector its saved cursor, the token and a syncing status", async () => {
		await run(connector(async (_ctx, emit) => emit([item(1)], { page: 7 })));
		let seen: { cursor: Cursor | null; token: string; status: string } | null =
			null;
		await run(
			connector(async (ctx) => {
				seen = {
					cursor: ctx.cursor,
					token: await ctx.creds(),
					status: (await source()).status,
				};
			}),
		);
		expect(seen).toEqual({
			cursor: { page: 7 },
			token: TOKEN,
			status: "syncing",
		});
	});

	it("keeps the cursor and items of the last good batch when an upsert throws", async () => {
		const tooBig = Array.from({ length: 501 }, (_, n) => item(100 + n));
		await expect(
			run(
				connector(async (_ctx, emit) => {
					await emit([item(1)], { page: 1 });
					await emit(tooBig, { page: 2 });
				}),
			),
		).rejects.toThrow(/500/);
		expect(await cursor()).toEqual({ page: 1 });
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM items",
		);
		expect(rows[0].n).toBe(1);
		expect((await source()).status).toBe("failing");
	});

	it("marks a permanent auth error needs_reconnect, and other permanent errors failing", async () => {
		await expect(
			run(
				connector(async () => {
					throw new PermanentError("token revoked");
				}),
			),
		).rejects.toBeInstanceOf(PermanentError);
		expect(await source()).toEqual({
			status: "needs_reconnect",
			last_error: "token revoked",
		});

		await expect(
			run(
				connector(async () => {
					throw new PermanentError("repository o/r not found", "failing");
				}),
			),
		).rejects.toBeInstanceOf(PermanentError);
		expect(await source()).toEqual({
			status: "failing",
			last_error: "repository o/r not found",
		});
	});

	it("treats an undecryptable credential as needs_reconnect, never a retry loop", async () => {
		const other = createCipher([{ kid: "k1", key: randomBytes(32) }]);
		await expect(
			runSync({
				pool: db.pool,
				cipher: other,
				workspaceId: "ws_a",
				sourceId: "src_a",
				connector: connector(async (ctx) => {
					await ctx.creds();
				}),
			}),
		).rejects.toBeInstanceOf(PermanentError);
		expect((await source()).status).toBe("needs_reconnect");
	});

	it("stores a short, secret-free last_error", async () => {
		await expect(
			run(
				connector(async (ctx) => {
					const token = await ctx.creds();
					throw new Error(
						`request failed with ${token} and ghp_anotherToken99 / Bearer xyz.abc ${"x".repeat(500)}`,
					);
				}),
			),
		).rejects.toThrow();
		const { status, last_error } = await source();
		expect(status).toBe("failing");
		expect(last_error?.length).toBeLessThanOrEqual(300);
		expect(last_error).not.toContain(TOKEN);
		expect(last_error).not.toContain("ghp_anotherToken99");
		expect(last_error).not.toContain("xyz.abc");
		expect(last_error).toContain("[redacted]");
	});

	it("redacts credential-shaped values but keeps plain words", () => {
		expect(safeErrorMessage(new Error("token revoked"), [])).toBe(
			"token revoked",
		);
		expect(
			safeErrorMessage(
				new Error("bad token=abcdefghijklmnopqrstuvwxyz0123"),
				[],
			),
		).toBe("bad token=[redacted]");
		expect(safeErrorMessage("plain string", ["plain"])).toBe(
			"[redacted] string",
		);
	});

	it("refuses another workspace's source and leaves it untouched", async () => {
		await expect(
			run(
				connector(async () => {}),
				"src_b",
				"ws_a",
			),
		).rejects.toThrow(/source not found/);
		expect((await source("src_b")).status).toBe("new");
	});

	describe("workspace-scoped writes", () => {
		it("setSourceStatus only touches the workspace's own source", async () => {
			const a = forWorkspace(db.pool, "ws_a");
			expect(await a.setSourceStatus("src_b", "failing", "x")).toBe(false);
			expect((await source("src_b")).status).toBe("new");
			expect(await a.setSourceStatus("src_a", "healthy", null)).toBe(true);
		});

		it("getCursor and saveCursor never cross workspaces", async () => {
			const a = forWorkspace(db.pool, "ws_a");
			const b = forWorkspace(db.pool, "ws_b");
			await b.saveCursor("src_b", { page: 9 });
			expect(await a.getCursor("src_b")).toBeNull();
			await expect(a.saveCursor("src_b", { page: 1 })).rejects.toThrow(
				/source not found/,
			);
			expect(await b.getCursor("src_b")).toEqual({ page: 9 });
		});

		it("createSource writes into the workspace's own scope", async () => {
			const a = forWorkspace(db.pool, "ws_a");
			const id = await a.createSource("gcal", { account: "me" });
			expect((await a.getSource(id))?.kind).toBe("gcal");
			expect(await forWorkspace(db.pool, "ws_b").getSource(id)).toBeNull();
		});
	});
});
