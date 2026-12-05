import { randomBytes } from "node:crypto";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	createGithubConnector,
	type GithubCursor,
} from "../../src/connectors/github.js";
import { runSync } from "../../src/connectors/run.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient } from "../../src/http/client.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureJson, useMockServer } from "../helpers/msw.js";

const API = "https://api.github.com";
const TOKEN = "github_pat_fixtureToken_0123456789";
// GitHub's issue list can lag behind writes by seconds, so each sync asks
// again from 5 minutes before the newest update it has seen.
const OVERLAP_MS = 5 * 60_000;
const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
type Issue = Record<string, unknown> & { number: number; updated_at: string };

const template = fixtureJson<Issue[]>("github/issues-page1.json")[0] as Issue;

// Issue n, updated n minutes after a fixed time: pages sorted by updated asc.
function issue(n: number, overrides: Partial<Issue> = {}): Issue {
	return {
		...template,
		id: 9_100_000 + n,
		number: n,
		title: `Issue ${n}`,
		html_url: `https://github.com/octo/hub/issues/${n}`,
		updated_at: new Date(Date.UTC(2026, 9, 1, 0, n))
			.toISOString()
			.replace(".000", ""),
		...overrides,
	};
}

const issuesUrl = (repo: string) => `${API}/repos/${repo}/issues`;

describe("p2 GitHub incremental sync", () => {
	const server = useMockServer();
	let db: TestDb;
	const connector = createGithubConnector({
		request: createHttpClient({ sleep: async () => {} }),
	});
	const sync = () =>
		runSync<GithubCursor>({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_gh",
			connector,
		});

	async function cursor(): Promise<GithubCursor | null> {
		const { rows } = await db.pool.query(
			"SELECT cursor FROM sync_cursors WHERE source_id = 'src_gh'",
		);
		return rows[0]?.cursor ?? null;
	}

	async function counts() {
		const { rows } = await db.pool.query(
			`SELECT (SELECT count(*)::int FROM items) AS items,
			        (SELECT count(*)::int FROM item_changes) AS changes`,
		);
		return rows[0] as { items: number; changes: number };
	}

	async function useRepos(repos: string[]) {
		await db.pool.query(
			"UPDATE sources SET settings = $1 WHERE id = 'src_gh'",
			[{ account: "octo", repos }],
		);
	}

	// Serves `all` issues for octo/hub, 100 per page with Link headers,
	// filtered by ?since. Like GitHub, the ETag depends on the query, and a
	// matching If-None-Match gets 304.
	function serveRepo(all: Issue[]) {
		const seen: {
			since: string | null;
			inm: string | null;
			page: string | null;
			status: number;
		}[] = [];
		server.use(
			http.get(issuesUrl("octo/hub"), ({ request }) => {
				const url = new URL(request.url);
				const since = url.searchParams.get("since");
				const inm = request.headers.get("if-none-match");
				const page = Number(url.searchParams.get("page") ?? "1");
				const record = { since, inm, page: url.searchParams.get("page") };
				expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
				expect(request.headers.get("x-github-api-version")).toBe("2022-11-28");
				const matching = all.filter((i) => !since || i.updated_at >= since);
				const etag = `"${since ?? "all"}|${matching.map((i) => `${i.number}:${i.updated_at}:${i.title}`).join(",")}"`;
				if (inm === etag) {
					seen.push({ ...record, status: 304 });
					return new HttpResponse(null, { status: 304 });
				}
				seen.push({ ...record, status: 200 });
				const body = matching.slice((page - 1) * 100, page * 100);
				const headers: Record<string, string> = { etag };
				if (page * 100 < matching.length) {
					const next = new URL(url);
					next.searchParams.set("page", String(page + 1));
					headers.link = `<${next}>; rel="next", <${next}>; rel="last"`;
				}
				return HttpResponse.json(body, { headers });
			}),
		);
		return seen;
	}

	beforeAll(async () => {
		db = await createTestDb("github");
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
			 VALUES ('src_gh', 'ws_a', 'github', '{"account":"octo","repos":["octo/hub"]}')`,
		);
		await saveCredential(db.pool, cipher, "ws_a", "src_gh", TOKEN);
	});

	it("follows Link pages: 3 pages → 250 items, then a cursor with overlap and ETag", async () => {
		const all = Array.from({ length: 250 }, (_, i) => issue(i + 1));
		const seen = serveRepo(all);
		expect(await sync()).toEqual({ created: 250, updated: 0, deleted: 0 });
		expect(seen.map((s) => s.page)).toEqual([null, "2", "3"]);
		expect(await counts()).toEqual({ items: 250, changes: 250 });
		const last = all[249]?.updated_at as string;
		const c = await cursor();
		expect(c?.repos["octo/hub"]?.since).toBe(
			new Date(Date.parse(last) - OVERLAP_MS).toISOString(),
		);
		expect(c?.repos["octo/hub"]?.etag).toMatch(/^"all\|/);
	});

	it("asks with If-None-Match next time and stores nothing on 304", async () => {
		const all = Array.from({ length: 3 }, (_, i) => issue(i + 1));
		const seen = serveRepo(all);
		await sync();
		// Second run: a new since, so a new query and a 200 with the overlap item.
		await sync();
		// Third run: the same query as the second, so the stored ETag matches.
		const before = await counts();
		expect(await sync()).toEqual({ created: 0, updated: 0, deleted: 0 });
		expect(seen.map((r) => r.status)).toEqual([200, 200, 304]);
		expect(seen[2]?.inm).toMatch(/^"2026-/);
		expect(await counts()).toEqual(before);
	});

	it("re-fetches the overlap window without recording new changes", async () => {
		const all = Array.from({ length: 3 }, (_, i) => issue(i + 1));
		const seen = serveRepo(all);
		await sync();
		const before = await counts();
		expect(await sync()).toEqual({ created: 0, updated: 0, deleted: 0 });
		// A real 200 that included the newest issue again, and still no change rows.
		expect(seen[1]).toMatchObject({
			status: 200,
			since: new Date(
				Date.parse(all[2]?.updated_at as string) - OVERLAP_MS,
			).toISOString(),
		});
		expect(await counts()).toEqual(before);
	});

	it("catches an issue that appears in the list late, behind a newer one", async () => {
		// Issue 2 was updated before issue 3, but GitHub's list didn't show it
		// yet when the first sync ran (seen live: about 7 s of lag).
		const all = [issue(1), issue(2), issue(3)];
		let lagging = true;
		server.use(
			http.get(issuesUrl("octo/hub"), ({ request }) => {
				const since = new URL(request.url).searchParams.get("since");
				const visible = all.filter(
					(i) =>
						!(lagging && i.number === 2) && (!since || i.updated_at >= since),
				);
				return HttpResponse.json(visible);
			}),
		);
		expect(await sync()).toEqual({ created: 2, updated: 0, deleted: 0 });
		lagging = false;
		expect(await sync()).toEqual({ created: 1, updated: 0, deleted: 0 });
		expect((await counts()).items).toBe(3);
	});

	it("records an update when an issue changes later", async () => {
		const all = [issue(1), issue(2)];
		const seen = serveRepo(all);
		await sync();
		all[1] = issue(2, { title: "Renamed", updated_at: "2026-11-01T00:00:00Z" });
		expect(await sync()).toEqual({ created: 0, updated: 1, deleted: 0 });
		expect(seen.map((r) => r.status)).toEqual([200, 200]);
	});

	it("maps issues and pull requests, caps bodies and keeps raw minimal", async () => {
		const [plain, pr] = fixtureJson<Issue[]>("github/issues-page1.json");
		const long = { ...(plain as Issue), number: 3, body: "x".repeat(70_000) };
		server.use(
			http.get(issuesUrl("octo/hub"), () =>
				HttpResponse.json([plain, pr, long]),
			),
		);
		await sync();
		const { rows } = await db.pool.query(
			"SELECT natural_key, kind, title, url, author, occurred_at, length(body) AS body_len, raw FROM items ORDER BY natural_key",
		);
		expect(rows[0]).toMatchObject({
			natural_key: "octo/hub#1",
			kind: "issue",
			title: "Sync stalls after token rotation",
			url: "https://github.com/example-org/demo-repo/issues/1",
			author: "fixture-alice",
			occurred_at: new Date("2026-10-01T09:00:00Z"),
			raw: { state: "open", labels: ["bug"], closed_at: null },
		});
		expect(rows[1]).toMatchObject({
			natural_key: "octo/hub#2",
			kind: "pull_request",
		});
		expect(rows[2].body_len).toBe(64 * 1024);
		expect(JSON.stringify(rows.map((r) => r.raw))).not.toContain(
			"Steps to reproduce",
		);
	});

	it("skips malformed records and stores the rest", async () => {
		server.use(
			http.get(issuesUrl("octo/hub"), () =>
				HttpResponse.json([
					issue(1),
					{ number: "two" },
					issue(3, { html_url: "not a url" }),
					issue(4),
				]),
			),
		);
		expect(await sync()).toEqual({ created: 2, updated: 0, deleted: 0 });
		const { rows } = await db.pool.query(
			"SELECT natural_key FROM items ORDER BY natural_key",
		);
		expect(rows.map((r) => r.natural_key)).toEqual([
			"octo/hub#1",
			"octo/hub#4",
		]);
	});

	it("keeps a separate cursor per repository", async () => {
		await useRepos(["octo/hub", "octo/docs"]);
		serveRepo([issue(1)]);
		server.use(
			http.get(issuesUrl("octo/docs"), () =>
				HttpResponse.json([issue(5)], { headers: { etag: '"docs"' } }),
			),
		);
		await sync();
		const c = await cursor();
		expect(Object.keys(c?.repos ?? {})).toEqual(["octo/hub", "octo/docs"]);
		expect(c?.repos["octo/docs"]?.etag).toBe('"docs"');
		expect((await counts()).items).toBe(2);
	});

	it("keeps page 1 and its cursor when page 2 fails, and resumes from there", async () => {
		const all = Array.from({ length: 150 }, (_, i) => issue(i + 1));
		let failPage2 = true;
		server.use(
			http.get(issuesUrl("octo/hub"), ({ request }) => {
				const url = new URL(request.url);
				if (url.searchParams.get("page") === "2" && failPage2) {
					return new HttpResponse(null, { status: 500 });
				}
				// A stable ETag: if page 1's ETag were saved before page 2 was
				// stored, the retry would get 304 and lose page 2 for good.
				const etag = '"stable"';
				if (request.headers.get("if-none-match") === etag) {
					return new HttpResponse(null, { status: 304 });
				}
				const since = url.searchParams.get("since");
				const matching = all.filter((i) => !since || i.updated_at >= since);
				const page = Number(url.searchParams.get("page") ?? "1");
				const next = new URL(url);
				next.searchParams.set("page", String(page + 1));
				return HttpResponse.json(matching.slice((page - 1) * 100, page * 100), {
					headers:
						page * 100 < matching.length
							? { etag, link: `<${next}>; rel="next"` }
							: { etag },
				});
			}),
		);
		await expect(sync()).rejects.toThrow(/500/);
		expect((await counts()).items).toBe(100);
		const since = (await cursor())?.repos["octo/hub"]?.since;
		expect(since).toBe(
			new Date(
				Date.parse(all[99]?.updated_at as string) - OVERLAP_MS,
			).toISOString(),
		);
		expect((await cursor())?.repos["octo/hub"]?.etag).toBeUndefined();

		failPage2 = false;
		expect(await sync()).toEqual({ created: 50, updated: 0, deleted: 0 });
		expect((await counts()).items).toBe(150);
	});

	it("refuses to follow a next link to another host with the token", async () => {
		server.use(
			http.get(issuesUrl("octo/hub"), () =>
				HttpResponse.json([issue(1)], {
					headers: {
						link: '<https://evil.example.com/steal?page=2>; rel="next"',
					},
				}),
			),
		);
		await expect(sync()).rejects.toThrow(/unexpected pagination link/);
	});

	it("rejects repository names that could change the request path", async () => {
		await useRepos(["octo/hub/../../user"]);
		await expect(sync()).rejects.toThrow();
		expect((await counts()).items).toBe(0);
	});
});
