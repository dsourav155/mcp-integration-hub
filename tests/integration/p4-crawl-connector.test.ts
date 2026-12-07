import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { main } from "../../src/cli.js";
import { loadAllowList } from "../../src/connectors/crawl/allowlist.js";
import { createBreaker } from "../../src/connectors/crawl/breaker.js";
import { createCrawlConnector } from "../../src/connectors/crawl/index.js";
import { createConnectors } from "../../src/connectors/index.js";
import { runSync } from "../../src/connectors/run.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { forWorkspace } from "../../src/db/repo.js";
import { createHttpClient, type HttpResponse } from "../../src/http/client.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureText } from "../helpers/msw.js";

const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const RSS = "https://blog.example.org/feed.xml";
const ATOM = "https://changelog.example.net/feed.atom";
const PAGE = "https://status.example.com/";
const ALLOW = [
	{ url: RSS, kind: "rss" as const },
	{ url: ATOM, kind: "atom" as const },
	{ url: PAGE, kind: "page" as const },
];

type Reply = { status: number; body?: string; etag?: string };

// A fake web: each URL answers from `pages` (a function so it can change
// between syncs); robots.txt is 404 unless set. Records every request.
function web(pages: Record<string, Reply | (() => Reply)>) {
	const requested: string[] = [];
	const fetch = async (
		url: string,
		options: { headers?: Record<string, string> } = {},
	): Promise<HttpResponse> => {
		requested.push(url);
		const entry = pages[url];
		const reply = typeof entry === "function" ? entry() : entry;
		if (!reply)
			return { status: 404, headers: new Headers(), body: Buffer.alloc(0) };
		if (reply.etag && options.headers?.["if-none-match"] === reply.etag) {
			return { status: 304, headers: new Headers(), body: Buffer.alloc(0) };
		}
		const headers = new Headers();
		if (reply.etag) headers.set("etag", reply.etag);
		return {
			status: reply.status,
			headers,
			body: Buffer.from(reply.body ?? ""),
		};
	};
	return { fetch, requested };
}

const healthy = () =>
	web({
		[RSS]: {
			status: 200,
			body: fixtureText("crawl/feed.rss.xml"),
			etag: '"r1"',
		},
		[ATOM]: {
			status: 200,
			body: fixtureText("crawl/feed.atom.xml"),
			etag: '"a1"',
		},
		[PAGE]: { status: 200, body: fixtureText("crawl/page.html"), etag: '"p1"' },
	});

// No waiting between requests in tests; the pacing has its own tests.
const noWait = {
	run: <T>(_u: string, _d: number, task: () => Promise<T>) => task(),
};

describe("p4 crawl connector", () => {
	let db: TestDb;

	const sync = (connector: ReturnType<typeof createCrawlConnector>) =>
		runSync({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_crawl",
			connector,
		});

	async function count(sql: string) {
		return (await db.pool.query(sql)).rows[0].n as number;
	}

	beforeAll(async () => {
		db = await createTestDb("crawlconn");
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
			"INSERT INTO sources (id, workspace_id, kind, settings) VALUES ('src_crawl', 'ws_a', 'crawl', '{}')",
		);
	});

	it("crawls every allow-listed feed and page, then skips them when unchanged", async () => {
		const site = healthy();
		const connector = createCrawlConnector({
			allowList: ALLOW,
			fetch: site.fetch,
			polite: noWait,
		});
		expect(await sync(connector)).toEqual({
			created: 5,
			updated: 0,
			deleted: 0,
		});
		const { rows } = await db.pool.query(
			"SELECT kind, natural_key FROM items ORDER BY natural_key",
		);
		expect(rows.map((r) => r.kind).sort()).toEqual([
			"page",
			"post",
			"post",
			"post",
			"post",
		]);
		expect(
			await count(
				"SELECT count(*)::int AS n FROM crawl_pages WHERE url NOT LIKE '%robots.txt'",
			),
		).toBe(3);

		site.requested.length = 0;
		expect(await sync(connector)).toEqual({
			created: 0,
			updated: 0,
			deleted: 0,
		});
		// robots.txt is cached; each page is asked for once and answers 304.
		expect(site.requested.sort()).toEqual([ATOM, RSS, PAGE].sort());
	});

	it("doesn't mark a page as seen when storing its items fails", async () => {
		const site = healthy();
		const connector = createCrawlConnector({
			allowList: [ALLOW[0] as (typeof ALLOW)[number]],
			fetch: site.fetch,
			polite: noWait,
		});
		const source = await forWorkspace(db.pool, "ws_a").getSource("src_crawl");
		if (!source) throw new Error("fixture source missing");
		await expect(
			connector.sync(
				{
					source,
					cursor: null,
					creds: async () => "",
					saveCreds: async () => {},
					signal: new AbortController().signal,
					repo: forWorkspace(db.pool, "ws_a"),
				},
				async () => {
					throw new Error("database unavailable");
				},
			),
		).rejects.toThrow(/every allow-listed URL failed/);
		expect(await count("SELECT count(*)::int AS n FROM crawl_pages")).toBe(0);

		// The next sync fetches the page in full again and stores it.
		expect(await sync(connector)).toEqual({
			created: 2,
			updated: 0,
			deleted: 0,
		});
	});

	it("stores a big feed in batches of at most 500", async () => {
		const items = Array.from(
			{ length: 1_201 },
			(_, i) => `<item><guid>g${i}</guid><title>Post ${i}</title></item>`,
		).join("");
		const site = web({
			[RSS]: {
				status: 200,
				body: `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${items}</channel></rss>`,
			},
		});
		const connector = createCrawlConnector({
			allowList: [ALLOW[0] as (typeof ALLOW)[number]],
			fetch: site.fetch,
			polite: noWait,
		});
		expect(await sync(connector)).toEqual({
			created: 1_201,
			updated: 0,
			deleted: 0,
		});
	});

	it("never requests a page robots.txt disallows, and still crawls the rest", async () => {
		const site = web({
			"https://status.example.com/robots.txt": {
				status: 200,
				body: "User-agent: *\nDisallow: /\n",
			},
			[RSS]: { status: 200, body: fixtureText("crawl/feed.rss.xml") },
			[ATOM]: { status: 200, body: fixtureText("crawl/feed.atom.xml") },
			[PAGE]: { status: 200, body: fixtureText("crawl/page.html") },
		});
		const connector = createCrawlConnector({
			allowList: ALLOW,
			fetch: site.fetch,
			polite: noWait,
		});
		expect(await sync(connector)).toEqual({
			created: 4,
			updated: 0,
			deleted: 0,
		});
		expect(site.requested).not.toContain(PAGE);
	});

	it("a broken host doesn't block the others, and its circuit opens after 3 failures", async () => {
		let t = Date.parse("2026-12-07T00:00:00Z");
		const site = web({
			[RSS]: {
				status: 200,
				body: fixtureText("crawl/feed.rss.xml"),
				etag: '"r1"',
			},
			[ATOM]: { status: 503 },
		});
		const connector = createCrawlConnector({
			allowList: ALLOW.slice(0, 2),
			fetch: site.fetch,
			polite: noWait,
			breaker: createBreaker({ now: () => t }),
		});
		expect(await sync(connector)).toEqual({
			created: 2,
			updated: 0,
			deleted: 0,
		});
		const { rows } = await db.pool.query(
			"SELECT status, last_error FROM sources WHERE id = 'src_crawl'",
		);
		expect(rows[0]).toEqual({ status: "healthy", last_error: null });

		await sync(connector);
		await sync(connector);
		const atomRequests = () => site.requested.filter((u) => u === ATOM).length;
		expect(atomRequests()).toBe(3);
		await sync(connector);
		expect(atomRequests()).toBe(3);

		// After 30 minutes one probe goes through.
		t += 30 * 60_000;
		await sync(connector);
		expect(atomRequests()).toBe(4);
	});

	it("fails the sync when every entry fails", async () => {
		const site = web({ [RSS]: { status: 500 }, [ATOM]: { status: 500 } });
		const connector = createCrawlConnector({
			allowList: ALLOW.slice(0, 2),
			fetch: site.fetch,
			polite: noWait,
		});
		await expect(sync(connector)).rejects.toThrow(
			/every allow-listed URL failed/,
		);
		const { rows } = await db.pool.query(
			"SELECT status FROM sources WHERE id = 'src_crawl'",
		);
		expect(rows[0].status).toBe("failing");
	});

	it("goes through the SSRF guard by default: an internal address is never fetched", async () => {
		// Even when allow-listed by mistake, the guard refuses the address, so
		// robots.txt counts as unreachable and the page is skipped unrequested.
		const connects = vi.spyOn(Socket.prototype, "connect");
		const connector = createCrawlConnector({
			allowList: [{ url: "https://127.0.0.1/feed", kind: "rss" }],
			polite: noWait,
		});
		expect(await sync(connector)).toEqual({
			created: 0,
			updated: 0,
			deleted: 0,
		});
		expect(await count("SELECT count(*)::int AS n FROM crawl_pages")).toBe(0);
		// Database connections use their own port; nothing tried port 443.
		const to443 = connects.mock.calls.filter((args) =>
			JSON.stringify(args.flat(), (_k, v) =>
				typeof v === "function" ? undefined : v,
			).includes('"port":443'),
		);
		connects.mockRestore();
		expect(to443).toEqual([]);
	});

	describe("allow-list file", () => {
		const dir = mkdtempSync(join(tmpdir(), "allow-"));
		const file = (name: string, content: unknown) => {
			const path = join(dir, name);
			writeFileSync(path, JSON.stringify(content));
			return path;
		};

		it("loads valid entries and treats a missing file as empty", () => {
			expect(loadAllowList(file("ok.json", ALLOW))).toEqual(ALLOW);
			expect(loadAllowList(join(dir, "missing.json"))).toEqual([]);
		});

		it("rejects more than 20 entries, bad kinds and non-http URLs", () => {
			const many = Array.from({ length: 21 }, (_, i) => ({
				url: `https://e${i}.example.com/feed`,
				kind: "rss",
			}));
			expect(() => loadAllowList(file("many.json", many))).toThrow();
			expect(() =>
				loadAllowList(file("kind.json", [{ url: RSS, kind: "video" }])),
			).toThrow();
			expect(() =>
				loadAllowList(
					file("scheme.json", [{ url: "file:///etc/passwd", kind: "page" }]),
				),
			).toThrow();
		});

		it("registers the crawl connector only when the allow-list has entries", () => {
			const request = createHttpClient();
			expect(Object.keys(createConnectors({ request }))).not.toContain("crawl");
			expect(
				Object.keys(createConnectors({ request, crawlAllowList: [] })),
			).not.toContain("crawl");
			expect(
				Object.keys(createConnectors({ request, crawlAllowList: ALLOW })),
			).toContain("crawl");
		});
	});

	describe("cli source add crawl", () => {
		const env = () => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
		});

		it("adds one crawl source per workspace and audits it", async () => {
			await db.pool.query("DELETE FROM sources");
			const out: string[] = [];
			const code = await main(
				["source", "add", "crawl", "--workspace", "ws_a"],
				env(),
				(l) => out.push(l),
			);
			expect(code).toBe(0);
			expect(out.join("\n")).toMatch(/^added source \w+ \(crawl\)$/);
			expect(
				await count(
					"SELECT count(*)::int AS n FROM audit_log WHERE action = 'source.connected'",
				),
			).toBe(1);

			const again: string[] = [];
			expect(
				await main(
					["source", "add", "crawl", "--workspace", "ws_a"],
					env(),
					(l) => again.push(l),
				),
			).toBe(1);
			expect(again.join("\n")).toMatch(/already exists/);
		});
	});
});
