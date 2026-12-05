import { randomBytes } from "node:crypto";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	createGcalConnector,
	type GcalCursor,
} from "../../src/connectors/gcal.js";
import { createConnectors } from "../../src/connectors/index.js";
import { runSync } from "../../src/connectors/run.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient } from "../../src/http/client.js";
import { PermanentError } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureJson, useMockServer } from "../helpers/msw.js";

const EVENTS =
	"https://www.googleapis.com/calendar/v3/calendars/primary/events";
const ACCESS = "ya29.fixtureAccessToken_0123456789";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const NINETY_DAYS_AGO = new Date(NOW - 90 * 24 * 3600_000).toISOString();
const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const page1 = fixtureJson<{ items: Record<string, unknown>[] }>(
	"gcal/events-page1.json",
);
const page2 = fixtureJson<{ items: Record<string, unknown>[] }>(
	"gcal/events-page2.json",
);

type Seen = {
	syncToken: string | null;
	pageToken: string | null;
	timeMin: string | null;
	status: number;
};

describe("p3 Google Calendar sync", () => {
	const server = useMockServer();
	let db: TestDb;
	const connector = createGcalConnector({
		request: createHttpClient({ sleep: async () => {} }),
		accessToken: async () => ACCESS,
		now: () => NOW,
	});
	const sync = () =>
		runSync<GcalCursor>({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_cal",
			connector,
		});

	// Like Google: no syncToken → the full listing (two fixture pages, ending
	// with nextSyncToken "sync-token-1"); a known syncToken → `incremental`;
	// any other syncToken → 410 Gone.
	function serveCalendar(
		incremental: Record<string, unknown>[] = [],
		nextSyncToken = "sync-token-2",
	) {
		const seen: Seen[] = [];
		server.use(
			http.get(EVENTS, ({ request }) => {
				const q = new URL(request.url).searchParams;
				expect(request.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
				expect(q.get("singleEvents")).toBe("true");
				expect(q.get("showDeleted")).toBe("true");
				expect(q.get("maxResults")).toBe("250");
				const record = {
					syncToken: q.get("syncToken"),
					pageToken: q.get("pageToken"),
					timeMin: q.get("timeMin"),
				};
				if (record.syncToken && record.syncToken !== "sync-token-1") {
					seen.push({ ...record, status: 410 });
					return HttpResponse.json(
						{ error: { code: 410, message: "Sync token is no longer valid" } },
						{ status: 410 },
					);
				}
				seen.push({ ...record, status: 200 });
				if (record.syncToken) {
					return HttpResponse.json({ items: incremental, nextSyncToken });
				}
				return HttpResponse.json(
					record.pageToken === "page-token-2" ? page2 : page1,
				);
			}),
		);
		return seen;
	}

	async function cursor(): Promise<GcalCursor | null> {
		const { rows } = await db.pool.query(
			"SELECT cursor FROM sync_cursors WHERE source_id = 'src_cal'",
		);
		return rows[0]?.cursor ?? null;
	}

	async function items() {
		const { rows } = await db.pool.query(
			`SELECT natural_key, kind, title, body, url, author, occurred_at, raw,
			        deleted_at IS NOT NULL AS deleted
			 FROM items ORDER BY natural_key`,
		);
		return rows;
	}

	beforeAll(async () => {
		db = await createTestDb("gcal");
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
			 VALUES ('src_cal', 'ws_a', 'gcal', '{"account":"primary"}')`,
		);
		await saveCredential(db.pool, cipher, "ws_a", "src_cal", "{}");
	});

	it("first run: last 90 days, follows pages, stores the sync token at the end", async () => {
		const seen = serveCalendar();
		expect(await sync()).toEqual({ created: 2, updated: 0, deleted: 1 });
		expect(seen).toEqual([
			{
				syncToken: null,
				pageToken: null,
				timeMin: NINETY_DAYS_AGO,
				status: 200,
			},
			{
				syncToken: null,
				pageToken: "page-token-2",
				timeMin: NINETY_DAYS_AGO,
				status: 200,
			},
		]);
		expect(await cursor()).toEqual({ syncToken: "sync-token-1" });
	});

	it("maps events to items as plain text, without attendees", async () => {
		serveCalendar();
		await sync();
		const [first, second, cancelled] = await items();
		expect(first).toMatchObject({
			natural_key: "evt0001fixture",
			kind: "event",
			title: "Weekly planning",
			body: "Agenda: roadmap review",
			url: "https://calendar.example.com/event?eid=evt0001fixture",
			author: null,
			occurred_at: new Date("2026-10-07T10:00:00Z"),
			deleted: false,
		});
		expect(second).toMatchObject({
			natural_key: "evt0002fixture",
			occurred_at: new Date("2026-10-20T00:00:00Z"),
			body: null,
		});
		expect(cancelled).toMatchObject({
			natural_key: "evt0003fixture",
			deleted: true,
		});
		const raw = JSON.stringify((await items()).map((r) => r.raw));
		expect(raw).not.toContain("@");
		expect(raw).not.toContain("attendees");
		expect(first.raw).toEqual({
			status: "confirmed",
			start: "2026-10-07T10:00:00Z",
			end: "2026-10-07T10:30:00Z",
		});
	});

	it("next run: only the sync token, records changes and deletions, stores the new token", async () => {
		const seen = serveCalendar([
			{
				...page1.items[0],
				summary: "Weekly planning (moved)",
				updated: "2026-11-01T00:00:00Z",
			},
			{
				id: "evt0002fixture",
				status: "cancelled",
				updated: "2026-11-02T00:00:00Z",
			},
		]);
		await sync();
		expect(await sync()).toEqual({ created: 0, updated: 1, deleted: 1 });
		expect(seen[2]).toEqual({
			syncToken: "sync-token-1",
			pageToken: null,
			timeMin: null,
			status: 200,
		});
		expect(await cursor()).toEqual({ syncToken: "sync-token-2" });
	});

	it("410 Gone: drops the token and does exactly one full resync, without duplicates", async () => {
		const seen = serveCalendar();
		await sync();
		await db.pool.query(
			`UPDATE sync_cursors SET cursor = '{"syncToken":"expired"}' WHERE source_id = 'src_cal'`,
		);
		const before = await items();
		expect(await sync()).toEqual({ created: 0, updated: 0, deleted: 0 });
		expect(
			seen.slice(2).map((s) => [s.syncToken, s.pageToken, s.status]),
		).toEqual([
			["expired", null, 410],
			[null, null, 200],
			[null, "page-token-2", 200],
		]);
		expect(await items()).toEqual(before);
		expect(await cursor()).toEqual({ syncToken: "sync-token-1" });
	});

	it("gives up instead of looping when the full resync is also refused", async () => {
		let calls = 0;
		server.use(
			http.get(EVENTS, () => {
				calls++;
				return HttpResponse.json({}, { status: 410 });
			}),
		);
		await db.pool.query(
			`INSERT INTO sync_cursors (source_id, cursor) VALUES ('src_cal', '{"syncToken":"expired"}')`,
		);
		await expect(sync()).rejects.toThrow(/410/);
		expect(calls).toBe(2);
	});

	it("keeps stored pages but not the sync token when a later page fails", async () => {
		server.use(
			http.get(EVENTS, ({ request }) =>
				new URL(request.url).searchParams.get("pageToken")
					? new HttpResponse(null, { status: 500 })
					: HttpResponse.json(page1),
			),
		);
		await expect(sync()).rejects.toThrow(/500/);
		expect((await items()).map((r) => r.natural_key)).toEqual([
			"evt0001fixture",
			"evt0002fixture",
		]);
		// Page 1 is stored, but no sync token: the next run starts a full pass.
		expect((await cursor())?.syncToken).toBeUndefined();
	});

	it("caps bodies at 16 KB of text and strips markup", async () => {
		server.use(
			http.get(EVENTS, () =>
				HttpResponse.json({
					items: [
						{
							...page1.items[0],
							description: `<script>steal()</script>${"<b>x</b>".repeat(20_000)}`,
						},
					],
					nextSyncToken: "t",
				}),
			),
		);
		await sync();
		const [row] = await items();
		expect(row.body).toBe("x".repeat(16 * 1024));
	});

	it("skips malformed events and stores the rest", async () => {
		server.use(
			http.get(EVENTS, () =>
				HttpResponse.json({
					items: [
						{ id: 42 },
						{ ...page1.items[0], htmlLink: "javascript:alert(1)" },
						page1.items[1],
					],
					nextSyncToken: "t",
				}),
			),
		);
		expect(await sync()).toEqual({ created: 1, updated: 0, deleted: 0 });
	});

	it("is registered only when a Google client id and secret are configured", () => {
		const request = createHttpClient();
		expect(Object.keys(createConnectors({ request }))).toEqual(["github"]);
		expect(
			Object.keys(createConnectors({ request, google: { clientId: "id" } })),
		).toEqual(["github"]);
		expect(
			Object.keys(
				createConnectors({
					request,
					google: { clientId: "id", clientSecret: "secret" },
				}),
			),
		).toEqual(["github", "gcal"]);
	});

	it("asks for a reconnect when Google rejects the access token (401)", async () => {
		server.use(http.get(EVENTS, () => new HttpResponse(null, { status: 401 })));
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PermanentError);
		const { rows } = await db.pool.query(
			"SELECT status FROM sources WHERE id = 'src_cal'",
		);
		expect(rows[0].status).toBe("needs_reconnect");
	});

	it("retries later on a usage limit (403 rateLimitExceeded) instead of failing for good", async () => {
		server.use(
			http.get(EVENTS, () =>
				HttpResponse.json(
					{ error: { errors: [{ reason: "rateLimitExceeded" }] } },
					{ status: 403 },
				),
			),
		);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(PermanentError);
	});
});
