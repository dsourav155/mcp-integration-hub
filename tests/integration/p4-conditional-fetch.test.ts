import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fetchPage, PAGE_LIMITS } from "../../src/connectors/crawl/page.js";
import { runSync } from "../../src/connectors/run.js";
import type { Connector } from "../../src/connectors/types.js";
import { createCipher } from "../../src/core/crypto.js";
import { sha256 } from "../../src/core/hash.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { forWorkspace } from "../../src/db/repo.js";
import { type HttpResponse, PayloadTooLarge } from "../../src/http/client.js";
import type { FetchOptions } from "../../src/http/ssrf.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const URL_ = "https://feeds.example.com/news.xml";
const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

type Reply = {
	status: number;
	body?: string;
	etag?: string;
	lastModified?: string;
};

// A fake site: answers each request with the next reply (the last repeats)
// and records the request headers and options it was sent.
function site(...replies: (Reply | null)[]) {
	const seen: { headers: Record<string, string>; options: FetchOptions }[] = [];
	const fetch = async (
		_url: string,
		options: FetchOptions = {},
	): Promise<HttpResponse | null> => {
		seen.push({ headers: { ...options.headers }, options });
		const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
		if (reply === null || reply === undefined) return null;
		const body = Buffer.from(reply.body ?? "");
		if (options.maxBytes !== undefined && body.length > options.maxBytes) {
			throw new PayloadTooLarge(options.maxBytes);
		}
		const headers = new Headers();
		if (reply.etag) headers.set("etag", reply.etag);
		if (reply.lastModified) headers.set("last-modified", reply.lastModified);
		return { status: reply.status, headers, body };
	};
	return { fetch, seen };
}

// Extraction stand-in: the words, ignoring markup and spacing.
const extract = (body: Buffer) =>
	body
		.toString("utf8")
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

describe("p4 conditional fetch and content fingerprints", () => {
	let db: TestDb;
	const repo = () => forWorkspace(db.pool, "ws_a");
	const page = (fetch: ReturnType<typeof site>["fetch"]) =>
		fetchPage({ repo: repo(), sourceId: "src_crawl", fetch }, URL_, extract);

	async function stored() {
		const { rows } = await db.pool.query(
			"SELECT etag, last_modified, content_hash, last_fetched_at FROM crawl_pages WHERE source_id = 'src_crawl' AND url = $1",
			[URL_],
		);
		return rows[0] ?? null;
	}

	beforeAll(async () => {
		db = await createTestDb("condfetch");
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
			 ('src_crawl', 'ws_a', 'crawl', '{}'), ('src_other', 'ws_b', 'crawl', '{}')`,
		);
	});

	it("first fetch: no conditional headers, capped at 2 MB and 15 s, state saved on commit", async () => {
		const { fetch, seen } = site({
			status: 200,
			body: "<p>Hello world</p>",
			etag: '"v1"',
			lastModified: "Mon, 07 Dec 2026 08:00:00 GMT",
		});
		const result = await page(fetch);
		expect(result.status).toBe("changed");
		if (result.status !== "changed") return;
		expect(result.text).toBe("Hello world");
		expect(seen[0]?.headers).toEqual({});
		expect(seen[0]?.options).toMatchObject({
			maxBytes: 2 * 1024 * 1024,
			timeoutMs: 15_000,
		});
		expect(PAGE_LIMITS).toEqual({
			maxBytes: 2 * 1024 * 1024,
			timeoutMs: 15_000,
		});

		// Nothing is recorded until the caller has stored what it extracted.
		expect(await stored()).toBeNull();
		await result.commit();
		const row = await stored();
		expect(row).toMatchObject({
			etag: '"v1"',
			last_modified: "Mon, 07 Dec 2026 08:00:00 GMT",
			content_hash: sha256("Hello world"),
		});
		expect(row.last_fetched_at).toBeInstanceOf(Date);
	});

	it("304: sends the stored validators and skips extraction", async () => {
		const first = site({
			status: 200,
			body: "Hello",
			etag: '"v1"',
			lastModified: "Mon, 07 Dec 2026 08:00:00 GMT",
		});
		const r1 = await page(first.fetch);
		if (r1.status === "changed") await r1.commit();

		let extracted = 0;
		const { fetch, seen } = site({ status: 304 });
		const r2 = await fetchPage(
			{ repo: repo(), sourceId: "src_crawl", fetch },
			URL_,
			(b) => {
				extracted++;
				return extract(b);
			},
		);
		expect(r2.status).toBe("unchanged");
		expect(extracted).toBe(0);
		expect(seen[0]?.headers).toEqual({
			"if-none-match": '"v1"',
			"if-modified-since": "Mon, 07 Dec 2026 08:00:00 GMT",
		});

		// A 304 without validators keeps the stored ones for the next request.
		if (r2.status === "unchanged") await r2.commit();
		expect(await stored()).toMatchObject({
			etag: '"v1"',
			last_modified: "Mon, 07 Dec 2026 08:00:00 GMT",
			content_hash: sha256("Hello"),
		});
	});

	it("same text behind a new ETag counts as unchanged, and the new ETag is kept", async () => {
		const r1 = await page(
			site({ status: 200, body: "<p>Hello   world</p>", etag: '"v1"' }).fetch,
		);
		if (r1.status === "changed") await r1.commit();

		const r2 = await page(
			site({ status: 200, body: "<div>Hello world</div>", etag: '"v2"' }).fetch,
		);
		expect(r2.status).toBe("unchanged");
		if (r2.status === "unchanged") await r2.commit();
		expect((await stored()).etag).toBe('"v2"');
	});

	it("different text is changed", async () => {
		const r1 = await page(
			site({ status: 200, body: "one", etag: '"v1"' }).fetch,
		);
		if (r1.status === "changed") await r1.commit();
		const r2 = await page(
			site({ status: 200, body: "two", etag: '"v2"' }).fetch,
		);
		expect(r2.status).toBe("changed");
	});

	it("without a commit the page counts as new again (no change lost after a crash)", async () => {
		const r1 = await page(
			site({ status: 200, body: "one", etag: '"v1"' }).fetch,
		);
		expect(r1.status).toBe("changed");
		const { fetch, seen } = site({ status: 200, body: "one", etag: '"v1"' });
		const r2 = await page(fetch);
		expect(seen[0]?.headers).toEqual({});
		expect(r2.status).toBe("changed");
	});

	it("aborts an oversize body and records nothing", async () => {
		const { fetch } = site({
			status: 200,
			body: "x".repeat(2 * 1024 * 1024 + 1),
		});
		await expect(page(fetch)).rejects.toBeInstanceOf(PayloadTooLarge);
		expect(await stored()).toBeNull();
	});

	it("fails on other statuses without recording anything or leaking the query string", async () => {
		const { fetch } = site({ status: 500 });
		const err = await fetchPage(
			{ repo: repo(), sourceId: "src_crawl", fetch },
			"https://feeds.example.com/news.xml?key=secret123",
			extract,
		).catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/500/);
		expect((err as Error).message).not.toContain("secret123");
		expect(await stored()).toBeNull();
	});

	it("reports a page robots.txt disallows, and records nothing", async () => {
		const result = await page(site(null).fetch);
		expect(result.status).toBe("disallowed");
		expect(await stored()).toBeNull();
	});

	it("never reads or writes another workspace's crawl state", async () => {
		await db.pool.query(
			"INSERT INTO crawl_pages (source_id, url, etag) VALUES ('src_other', $1, '\"theirs\"')",
			[URL_],
		);
		expect(await repo().getCrawlPage("src_other", URL_)).toBeNull();
		await expect(
			repo().saveCrawlPage("src_other", URL_, {
				etag: '"mine"',
				lastModified: null,
				contentHash: sha256("x"),
			}),
		).rejects.toThrow(/not found/);
		const { rows } = await db.pool.query(
			"SELECT etag FROM crawl_pages WHERE source_id = 'src_other'",
		);
		expect(rows).toEqual([{ etag: '"theirs"' }]);
	});

	it("in a sync: 304 and same-content refetches store no new changes", async () => {
		await saveCredential(db.pool, cipher, "ws_a", "src_crawl", "none");
		const replies = site(
			{ status: 200, body: "<p>Hello</p>", etag: '"v1"' },
			{ status: 304 },
			{ status: 200, body: "<b>Hello</b>", etag: '"v2"' },
			{ status: 200, body: "<b>Hello again</b>", etag: '"v3"' },
		);
		// A minimal crawl connector: one page, one item, stored only when changed.
		const connector: Connector<Record<string, never>> = {
			kind: "crawl",
			async sync(_ctx, emit) {
				const r = await page(replies.fetch);
				if (r.status === "changed") {
					await emit(
						[
							{
								naturalKey: URL_,
								kind: "page",
								title: null,
								body: r.text,
								updatedAt: new Date(),
							},
						],
						{},
					);
				}
				if (r.status !== "disallowed") await r.commit();
			},
		};
		const sync = () =>
			runSync({
				pool: db.pool,
				cipher,
				workspaceId: "ws_a",
				sourceId: "src_crawl",
				connector,
			});
		expect(await sync()).toEqual({ created: 1, updated: 0, deleted: 0 });
		expect(await sync()).toEqual({ created: 0, updated: 0, deleted: 0 });
		expect(await sync()).toEqual({ created: 0, updated: 0, deleted: 0 });
		expect(await sync()).toEqual({ created: 0, updated: 1, deleted: 0 });
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM item_changes",
		);
		expect(rows[0].n).toBe(2);
	});
});
