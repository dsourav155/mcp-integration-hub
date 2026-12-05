import { randomBytes } from "node:crypto";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { upsertItems } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { useMockServer } from "../helpers/msw.js";

const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const REFRESH = "1//fixtureRefreshToken_0123456789";

const SOURCES = [
	{ id: "src_cal", ws: "ws_a", kind: "gcal", account: "primary" },
	{ id: "src_gh", ws: "ws_a", kind: "github", account: "octo" },
	{ id: "src_other", ws: "ws_b", kind: "gcal", account: "primary" },
];

// Rows per table that belong to each source, following every path back to it.
const FOOTPRINT = {
	sources: "SELECT count(*)::int AS n FROM sources WHERE id = $1",
	items: "SELECT count(*)::int AS n FROM items WHERE source_id = $1",
	item_changes:
		"SELECT count(*)::int AS n FROM item_changes c JOIN items i ON i.id = c.item_id WHERE i.source_id = $1",
	outbox: `SELECT count(*)::int AS n FROM outbox o
	         WHERE o.payload->>'item_id' IN (SELECT id FROM items WHERE source_id = $1)
	            OR o.payload->>'source' = $1`,
	sync_cursors:
		"SELECT count(*)::int AS n FROM sync_cursors WHERE source_id = $1",
	credentials:
		"SELECT count(*)::int AS n FROM credentials WHERE source_id = $1",
	crawl_pages:
		"SELECT count(*)::int AS n FROM crawl_pages WHERE source_id = $1",
};

describe("p3 purge a source on disconnect", () => {
	const server = useMockServer();
	let db: TestDb;
	const env = () => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
	});

	async function cli(args: string[]) {
		const out: string[] = [];
		const code = await main(args, env(), (l) => out.push(l));
		return { code, out: out.join("\n") };
	}

	async function footprint(sourceId: string) {
		const result: Record<string, number> = {};
		for (const [table, sql] of Object.entries(FOOTPRINT)) {
			result[table] = (await db.pool.query(sql, [sourceId])).rows[0].n;
		}
		return result;
	}

	// Outbox rows of deleted items can't be found through items any more, so
	// they are counted up front by id.
	async function outboxFor(itemIds: string[]) {
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM outbox WHERE payload->>'item_id' = ANY($1::text[])",
			[itemIds],
		);
		return rows[0].n as number;
	}

	async function itemIds(sourceId: string): Promise<string[]> {
		const { rows } = await db.pool.query(
			"SELECT id FROM items WHERE source_id = $1",
			[sourceId],
		);
		return rows.map((r) => r.id);
	}

	function revokeEndpoint(status = 200) {
		const calls: Record<string, string>[] = [];
		server.use(
			http.post(REVOKE_URL, async ({ request }) => {
				calls.push(
					Object.fromEntries(new URLSearchParams(await request.text())),
				);
				return new HttpResponse(null, { status });
			}),
		);
		return calls;
	}

	beforeAll(async () => {
		db = await createTestDb("purge");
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
		for (const s of SOURCES) {
			await db.pool.query(
				"INSERT INTO sources (id, workspace_id, kind, settings) VALUES ($1, $2, $3, $4)",
				[s.id, s.ws, s.kind, { account: s.account, repos: ["octo/hub"] }],
			);
			await upsertItems(db.pool, s.ws, s.id, [
				{
					naturalKey: `${s.id}-1`,
					kind: "event",
					title: "one",
					updatedAt: new Date(),
				},
				{
					naturalKey: `${s.id}-2`,
					kind: "event",
					title: "two",
					updatedAt: new Date(),
				},
			]);
			await saveCredential(
				db.pool,
				cipher,
				s.ws,
				s.id,
				s.kind === "gcal"
					? JSON.stringify({
							access_token: "ya29.x",
							refresh_token: REFRESH,
							expires_at: new Date().toISOString(),
						})
					: "github_pat_fixture",
			);
			await db.pool.query(
				"INSERT INTO sync_cursors (source_id, cursor) VALUES ($1, '{}')",
				[s.id],
			);
			await db.pool.query(
				"INSERT INTO crawl_pages (source_id, url) VALUES ($1, 'https://example.com/feed')",
				[s.id],
			);
		}
	});

	it("deletes everything of the source in one go and revokes Google access", async () => {
		const calls = revokeEndpoint();
		const ids = await itemIds("src_cal");
		const othersBefore = [
			await footprint("src_gh"),
			await footprint("src_other"),
		];
		expect(await outboxFor(ids)).toBe(2);

		const { code, out } = await cli([
			"source",
			"delete",
			"src_cal",
			"--workspace",
			"ws_a",
			"--yes",
		]);
		expect(code).toBe(0);
		expect(out).toContain("deleted source src_cal (gcal): 2 items, 2 changes");
		expect(out).toContain("Google access revoked");

		expect(await footprint("src_cal")).toEqual({
			sources: 0,
			items: 0,
			item_changes: 0,
			outbox: 0,
			sync_cursors: 0,
			credentials: 0,
			crawl_pages: 0,
		});
		expect(await outboxFor(ids)).toBe(0);
		expect([await footprint("src_gh"), await footprint("src_other")]).toEqual(
			othersBefore,
		);

		expect(calls).toEqual([{ token: REFRESH }]);
		const { rows } = await db.pool.query(
			"SELECT workspace_id, actor, action, target, result FROM audit_log WHERE action = 'source.deleted'",
		);
		expect(rows).toEqual([
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.deleted",
				target: "src_cal",
				result: "ok",
			},
		]);
	});

	it("still deletes when Google can't revoke, and says where to remove access", async () => {
		revokeEndpoint(400);
		const { code, out } = await cli([
			"source",
			"delete",
			"src_cal",
			"--workspace",
			"ws_a",
			"--yes",
		]);
		expect(code).toBe(0);
		expect(out).toContain("https://myaccount.google.com/permissions");
		expect((await footprint("src_cal")).sources).toBe(0);
		expect(out).not.toContain(REFRESH);
	});

	it("deletes a GitHub source without calling Google, and points to the token", async () => {
		const calls = revokeEndpoint();
		const { code, out } = await cli([
			"source",
			"delete",
			"src_gh",
			"--workspace",
			"ws_a",
			"--yes",
		]);
		expect(code).toBe(0);
		expect(calls).toEqual([]);
		expect(out).toContain("github.com/settings/personal-access-tokens");
		expect((await footprint("src_gh")).items).toBe(0);
		expect((await footprint("src_cal")).items).toBe(2);
	});

	it("still deletes when the stored credential can't be decrypted", async () => {
		const calls = revokeEndpoint();
		await db.pool.query(
			"UPDATE credentials SET kid = 'gone' WHERE source_id = 'src_cal'",
		);
		const { code, out } = await cli([
			"source",
			"delete",
			"src_cal",
			"--workspace",
			"ws_a",
			"--yes",
		]);
		expect(code).toBe(0);
		expect(calls).toEqual([]);
		expect(out).toContain("https://myaccount.google.com/permissions");
		expect((await footprint("src_cal")).credentials).toBe(0);
	});

	it("refuses a source from another workspace", async () => {
		const calls = revokeEndpoint();
		const before = await footprint("src_other");
		const { code, out } = await cli([
			"source",
			"delete",
			"src_other",
			"--workspace",
			"ws_a",
			"--yes",
		]);
		expect(code).toBe(1);
		expect(out).toBe("source src_other not found");
		expect(await footprint("src_other")).toEqual(before);
		expect(calls).toEqual([]);
	});

	it("does nothing without --yes", async () => {
		const before = await footprint("src_cal");
		const { code, out } = await cli([
			"source",
			"delete",
			"src_cal",
			"--workspace",
			"ws_a",
		]);
		expect(code).toBe(2);
		expect(out).toContain("--yes");
		expect(await footprint("src_cal")).toEqual(before);
	});
});
