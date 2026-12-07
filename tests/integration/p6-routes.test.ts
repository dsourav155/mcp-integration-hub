import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey, type Scope } from "../../src/api/keys.js";
import { createCipher } from "../../src/core/crypto.js";
import { upsertItems } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const cursorSecret = randomBytes(32);

describe("p6 sources, items, search and changes routes", () => {
	let db: TestDb;
	const enqueued: { id: string; kind: string }[] = [];
	const keys: Record<string, Record<Scope, string>> = {};

	const app = (opts: { noQueue?: boolean } = {}) =>
		buildApp({
			pool: db.pool,
			cipher,
			cursorSecret,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
			enqueueSync: opts.noQueue
				? undefined
				: async (source) => {
						enqueued.push(source);
						return `job-${enqueued.length}`;
					},
		});

	const get = (
		a: ReturnType<typeof app>,
		url: string,
		ws = "ws_a",
		scope: Scope = "read",
	) =>
		a.inject({
			url,
			headers: { authorization: `Bearer ${keys[ws]?.[scope]}` },
		});

	async function seedItems(sourceId: string, ws: string, titles: string[]) {
		await upsertItems(
			db.pool,
			ws,
			sourceId,
			titles.map((title, i) => ({
				naturalKey: `${sourceId}-${i}`,
				kind: "issue",
				title,
				body: `body of ${title}`,
				url: `https://example.com/${sourceId}/${i}`,
				updatedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, i)),
			})),
		);
	}

	async function itemId(naturalKey: string) {
		const { rows } = await db.pool.query(
			"SELECT id FROM items WHERE natural_key = $1",
			[naturalKey],
		);
		return rows[0].id as string;
	}

	beforeAll(async () => {
		db = await createTestDb("apiroutes");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		enqueued.length = 0;
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A'), ('ws_b', 'B')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings, last_error) VALUES
			 ('src_gh', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub"]}', NULL),
			 ('src_cal', 'ws_a', 'gcal', 'needs_reconnect', '{"account":"primary"}', 'reconnect the calendar'),
			 ('src_b', 'ws_b', 'github', 'healthy', '{"account":"other","repos":["x/y"]}', NULL)`,
		);
		await db.pool.query(
			"INSERT INTO sync_cursors (source_id, cursor, updated_at) VALUES ('src_gh', '{}', '2026-12-01T10:00:00Z')",
		);
		for (const ws of ["ws_a", "ws_b"]) {
			keys[ws] = {} as Record<Scope, string>;
			for (const scope of ["read", "sync", "admin"] as Scope[]) {
				(keys[ws] as Record<Scope, string>)[scope] = (
					await createKey(db.pool, ws, [scope])
				).key;
			}
		}
		await seedItems("src_gh", "ws_a", ["Alpha bug", "Beta feature", "Gamma"]);
		await seedItems("src_b", "ws_b", ["Secret of B", "Alpha in B"]);
	});

	describe("GET /v1/sources", () => {
		it("lists the workspace's sources with status and last sync", async () => {
			const res = await get(app(), "/v1/sources");
			expect(res.statusCode).toBe(200);
			expect(res.json().data).toEqual([
				{
					id: "src_cal",
					kind: "gcal",
					status: "needs_reconnect",
					last_error: "reconnect the calendar",
					last_synced_at: null,
				},
				{
					id: "src_gh",
					kind: "github",
					status: "healthy",
					last_error: null,
					last_synced_at: "2026-12-01T10:00:00.000Z",
				},
			]);
		});
	});

	describe("POST /v1/sources/:id/sync", () => {
		const sync = (a: ReturnType<typeof app>, id: string, ws = "ws_a") =>
			a.inject({
				method: "POST",
				url: `/v1/sources/${id}/sync`,
				headers: { authorization: `Bearer ${keys[ws]?.sync}` },
			});

		it("queues a sync and answers 202 with the job id", async () => {
			const res = await sync(app(), "src_gh");
			expect(res.statusCode).toBe(202);
			expect(res.json().data).toEqual({ job_id: "job-1" });
			expect(enqueued).toEqual([{ id: "src_gh", kind: "github" }]);
		});

		it("refuses another workspace's or an unknown source with 404", async () => {
			for (const id of ["src_b", "src_nope"]) {
				const res = await sync(app(), id);
				expect(res.statusCode).toBe(404);
				expect(res.json().error.code).toBe("NOT_FOUND");
			}
			expect(enqueued).toEqual([]);
		});

		it("refuses a source that needs reconnecting with 409", async () => {
			const res = await sync(app(), "src_cal");
			expect(res.statusCode).toBe(409);
			expect(res.json().error.code).toBe("CONFLICT");
		});

		it("answers 503 when this process can't queue jobs", async () => {
			expect((await sync(app({ noQueue: true }), "src_gh")).statusCode).toBe(
				503,
			);
		});
	});

	describe("DELETE /v1/sources/:id", () => {
		const del = (a: ReturnType<typeof app>, id: string) =>
			a.inject({
				method: "DELETE",
				url: `/v1/sources/${id}`,
				headers: { authorization: `Bearer ${keys.ws_a?.admin}` },
			});

		it("deletes the source and everything stored for it", async () => {
			const res = await del(app(), "src_gh");
			expect(res.statusCode).toBe(200);
			expect(res.json().data).toEqual({ deleted: { items: 3, changes: 3 } });
			const { rows } = await db.pool.query(
				"SELECT count(*)::int AS n FROM items WHERE source_id = 'src_gh'",
			);
			expect(rows[0].n).toBe(0);
		});

		it("never deletes another workspace's source", async () => {
			expect((await del(app(), "src_b")).statusCode).toBe(404);
			const { rows } = await db.pool.query(
				"SELECT count(*)::int AS n FROM items WHERE source_id = 'src_b'",
			);
			expect(rows[0].n).toBe(2);
		});
	});

	describe("GET /v1/items", () => {
		it("lists live items newest first, without bodies, scoped to the workspace", async () => {
			const res = await get(app(), "/v1/items");
			expect(res.statusCode).toBe(200);
			const { items, next_cursor } = res.json().data;
			expect(items.map((i: { title: string }) => i.title)).toEqual([
				"Gamma",
				"Beta feature",
				"Alpha bug",
			]);
			expect(items[0]).toEqual({
				id: expect.any(String),
				source_id: "src_gh",
				kind: "issue",
				title: "Gamma",
				url: "https://example.com/src_gh/2",
				author: null,
				occurred_at: null,
				updated_at: "2026-11-01T00:00:02.000Z",
			});
			expect(next_cursor).toBeNull();

			// A deleted item drops out of the list.
			await db.pool.query(
				"UPDATE items SET deleted_at = now() WHERE natural_key = 'src_gh-1'",
			);
			const after = (await get(app(), "/v1/items")).json().data.items;
			expect(after.map((i: { title: string }) => i.title)).toEqual([
				"Gamma",
				"Alpha bug",
			]);
		});

		it("filters by source and kind, and bounds the limit", async () => {
			const a = app();
			expect(
				(await get(a, "/v1/items?source=src_b")).json().data.items,
			).toEqual([]);
			expect(
				(await get(a, "/v1/items?kind=pull_request")).json().data.items,
			).toEqual([]);
			expect(
				(await get(a, "/v1/items?limit=2")).json().data.items,
			).toHaveLength(2);
			for (const bad of ["limit=0", "limit=101", "limit=x", "cursor="]) {
				const res = await get(a, `/v1/items?${bad}`);
				expect(res.statusCode, bad).toBe(422);
			}
		});

		it("pages 1,000 items with no duplicates or gaps while new items arrive", async () => {
			// Timestamps a few microseconds apart, with ties: a cursor that kept
			// only milliseconds would skip or repeat items here.
			await db.pool.query(
				`INSERT INTO items (id, workspace_id, source_id, kind, natural_key, title, updated_at, content_hash)
				 SELECT 'it' || lpad(g::text, 5, '0'), 'ws_a', 'src_gh', 'issue', 'bulk-' || g, 'bulk ' || g,
				        timestamptz '2026-10-01T00:00:00Z' + ((g / 3) * interval '1 microsecond'),
				        '\\x00'
				 FROM generate_series(1, 1000) g`,
			);
			const a = app();
			const seen: string[] = [];
			let cursor: string | null = null;
			let page = 0;
			do {
				const res = await get(
					a,
					`/v1/items?source=src_gh&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
				);
				expect(res.statusCode).toBe(200);
				const data = res.json().data;
				seen.push(...data.items.map((i: { id: string }) => i.id));
				cursor = data.next_cursor;
				// New, newer items appear between pages.
				await upsertItems(db.pool, "ws_a", "src_gh", [
					{
						naturalKey: `late-${page++}`,
						kind: "issue",
						title: "late",
						updatedAt: new Date(),
					},
				]);
			} while (cursor);
			const bulk = seen.filter((id) => id.startsWith("it"));
			expect(new Set(seen).size).toBe(seen.length);
			expect(bulk).toHaveLength(1000);
			expect(bulk).toEqual(
				[...bulk]
					.sort()
					.reverse()
					.sort((x, y) => {
						// Newest first; within one timestamp, by id.
						const gx = Math.floor(Number(x.slice(2)) / 3);
						const gy = Math.floor(Number(y.slice(2)) / 3);
						return gy - gx || x.localeCompare(y);
					}),
			);
		});

		it("refuses a tampered, forged or foreign cursor with 422", async () => {
			const a = app();
			const first = (await get(a, "/v1/items?limit=1")).json().data
				.next_cursor as string;
			expect(first).toEqual(expect.any(String));
			const [payload, sig] = first.split(".") as [string, string];
			const json = Buffer.from(payload, "base64url").toString();
			const edited = Buffer.from(
				json.replace(/"i":"[^"]+"/, '"i":"zzz"'),
			).toString("base64url");
			const changesCursor = (await get(a, "/v1/changes?limit=1")).json().data
				.next_cursor as string;
			for (const bad of [
				`${edited}.${sig}`,
				`${payload}.${sig.slice(0, -2)}AA`,
				`${payload}`,
				"not-a-cursor",
				changesCursor,
			]) {
				const res = await get(a, `/v1/items?cursor=${encodeURIComponent(bad)}`);
				expect(res.statusCode, bad).toBe(422);
				expect(res.json().error.code).toBe("VALIDATION_ERROR");
			}
			// The genuine cursor still works.
			expect(
				(await get(a, `/v1/items?cursor=${encodeURIComponent(first)}`))
					.statusCode,
			).toBe(200);
		});
	});

	describe("GET /v1/items/:id", () => {
		it("returns one item with its body; other workspaces' and deleted items are 404", async () => {
			const a = app();
			const id = await itemId("src_gh-0");
			const res = await get(a, `/v1/items/${id}`);
			expect(res.statusCode).toBe(200);
			expect(res.json().data).toMatchObject({
				id,
				title: "Alpha bug",
				body: "body of Alpha bug",
			});
			expect(
				(await get(a, `/v1/items/${await itemId("src_b-0")}`)).statusCode,
			).toBe(404);
			await db.pool.query("UPDATE items SET deleted_at = now() WHERE id = $1", [
				id,
			]);
			expect((await get(a, `/v1/items/${id}`)).statusCode).toBe(404);
		});
	});

	describe("GET /v1/search", () => {
		it("ranks title hits above body hits and marks matches in a plain-text snippet", async () => {
			await upsertItems(db.pool, "ws_a", "src_gh", [
				{
					naturalKey: "body-only",
					kind: "issue",
					title: "Unrelated",
					body: "This mentions a database migration in passing.",
					updatedAt: new Date(),
				},
				{
					naturalKey: "title-hit",
					kind: "issue",
					title: "Database migration plan",
					body: "Steps for next week.",
					updatedAt: new Date(Date.UTC(2020, 0, 1)),
				},
			]);
			const res = await get(app(), "/v1/search?q=database%20migration");
			expect(res.statusCode).toBe(200);
			const results = res.json().data.results;
			expect(results.map((r: { title: string }) => r.title)).toEqual([
				"Database migration plan",
				"Unrelated",
			]);
			expect(results[1].snippet).toContain("«database»");
			expect(results[0]).toEqual({
				id: expect.any(String),
				title: "Database migration plan",
				url: null,
				snippet: expect.any(String),
				rank: expect.any(Number),
			});
		});

		it("never returns another workspace's or deleted items", async () => {
			const a = app();
			expect((await get(a, "/v1/search?q=secret")).json().data.results).toEqual(
				[],
			);
			const alpha = (await get(a, "/v1/search?q=alpha")).json().data.results;
			expect(alpha.map((r: { title: string }) => r.title)).toEqual([
				"Alpha bug",
			]);
			await db.pool.query(
				"UPDATE items SET deleted_at = now() WHERE natural_key = 'src_gh-0'",
			);
			expect((await get(a, "/v1/search?q=alpha")).json().data.results).toEqual(
				[],
			);
		});

		it("validates the query and limit", async () => {
			const a = app();
			for (const bad of [
				"",
				"q=",
				`q=${"x".repeat(201)}`,
				"q=a&limit=51",
				"q=a&limit=0",
			]) {
				expect((await get(a, `/v1/search?${bad}`)).statusCode, bad).toBe(422);
			}
			// Search syntax a user might type is fine, not an error.
			expect(
				(await get(a, '/v1/search?q="alpha bug" -gamma OR (x')).statusCode,
			).toBe(200);
		});
	});

	describe("GET /v1/changes", () => {
		it("pages the workspace's change log in order, from a point in time", async () => {
			const a = app();
			const all = (await get(a, "/v1/changes?limit=200")).json().data;
			expect(all.changes).toHaveLength(3);
			expect(all.changes[0]).toEqual({
				item_id: expect.any(String),
				change: "created",
				at: expect.any(String),
			});
			expect(all.next_cursor).toBeNull();

			const page1 = (await get(a, "/v1/changes?limit=2")).json().data;
			expect(page1.changes).toHaveLength(2);
			const page2 = (
				await get(
					a,
					`/v1/changes?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`,
				)
			).json().data;
			expect([...page1.changes, ...page2.changes]).toEqual(all.changes);

			const future = (
				await get(a, "/v1/changes?since=2999-01-01T00:00:00Z")
			).json().data;
			expect(future.changes).toEqual([]);
			for (const bad of ["since=yesterday", "limit=201"]) {
				expect((await get(a, `/v1/changes?${bad}`)).statusCode, bad).toBe(422);
			}
		});

		it("only shows the workspace's own changes", async () => {
			const b = (await get(app(), "/v1/changes", "ws_b")).json().data.changes;
			expect(b).toHaveLength(2);
			const ids = new Set(b.map((c: { item_id: string }) => c.item_id));
			expect(ids.has(await itemId("src_gh-0"))).toBe(false);
		});
	});
});
