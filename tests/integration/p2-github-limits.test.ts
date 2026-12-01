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
import { createHttpClient, RateLimited } from "../../src/http/client.js";
import { PermanentError } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureJson, useMockServer } from "../helpers/msw.js";

const ISSUES = "https://api.github.com/repos/octo/hub/issues";
const TOKEN = "github_pat_fixtureToken_0123456789";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const RESET = Math.floor(NOW / 1000) + 1800; // half an hour from "now"
const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const issues = fixtureJson<object[]>("github/issues-page1.json");

const limits = (remaining: number) => ({
	"x-ratelimit-limit": "5000",
	"x-ratelimit-remaining": String(remaining),
	"x-ratelimit-reset": String(RESET),
});

describe("p2 GitHub rate limits and permanent errors", () => {
	const server = useMockServer();
	let db: TestDb;
	let requests = 0;
	const sleeps: number[] = [];
	const connector = createGithubConnector({
		request: createHttpClient({
			sleep: async (ms) => void sleeps.push(ms),
			now: () => NOW,
		}),
		now: () => NOW,
	});
	const sync = () =>
		runSync<GithubCursor>({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_gh",
			connector,
		});

	// Answers every request to the issues endpoint with the given responses,
	// one per request (the last one repeats), counting requests.
	function respond(...responses: (() => Response)[]) {
		server.use(
			http.get(ISSUES, () => {
				const r = responses[Math.min(requests, responses.length - 1)];
				requests++;
				return r?.();
			}),
		);
	}

	async function source() {
		const { rows } = await db.pool.query(
			"SELECT status, last_error FROM sources WHERE id = 'src_gh'",
		);
		return rows[0] as { status: string; last_error: string | null };
	}

	async function itemCount(): Promise<number> {
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM items",
		);
		return rows[0].n;
	}

	beforeAll(async () => {
		db = await createTestDb("ghlimits");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		requests = 0;
		sleeps.length = 0;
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

	it("stores the page in hand, then stops at the reset time when fewer than 50 calls remain", async () => {
		respond(() =>
			HttpResponse.json(issues, {
				headers: {
					...limits(49),
					link: `<${ISSUES}?page=2>; rel="next"`,
				},
			}),
		);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(RateLimited);
		expect((err as RateLimited).retryAt.getTime()).toBe(RESET * 1000);
		expect(requests).toBe(1);
		expect(await itemCount()).toBe(2);
		// Paused, not broken.
		expect(await source()).toEqual({ status: "healthy", last_error: null });
	});

	it("finishes normally when the budget runs low on the very last page", async () => {
		respond(() => HttpResponse.json(issues, { headers: limits(10) }));
		expect(await sync()).toEqual({ created: 2, updated: 0, deleted: 0 });
	});

	it("waits for the reset when the primary limit is already exhausted (403, 0 remaining)", async () => {
		respond(
			() =>
				new HttpResponse('{"message":"API rate limit exceeded"}', {
					status: 403,
					headers: limits(0),
				}),
		);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(RateLimited);
		expect((err as RateLimited).retryAt.getTime()).toBe(RESET * 1000);
		expect(requests).toBe(1);
		expect((await source()).status).toBe("healthy");
	});

	it("honours Retry-After on a secondary limit (403)", async () => {
		respond(
			() =>
				new HttpResponse(
					'{"message":"You have exceeded a secondary rate limit"}',
					{ status: 403, headers: { "retry-after": "30" } },
				),
		);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(RateLimited);
		expect((err as RateLimited).retryAt.getTime()).toBe(NOW + 30_000);
		expect(requests).toBe(1);
	});

	it("rides out a short secondary limit (429, Retry-After 2) inside the request", async () => {
		respond(
			() =>
				new HttpResponse(null, {
					status: 429,
					headers: { "retry-after": "2" },
				}),
			() => HttpResponse.json(issues),
		);
		expect(await sync()).toEqual({ created: 2, updated: 0, deleted: 0 });
		expect(sleeps).toEqual([2_000]);
	});

	it("marks a rejected token needs_reconnect after one request, with no retry", async () => {
		respond(
			() =>
				new HttpResponse('{"message":"Bad credentials"}', {
					status: 401,
					headers: limits(4999),
				}),
		);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PermanentError);
		expect(requests).toBe(1);
		const { status, last_error } = await source();
		expect(status).toBe("needs_reconnect");
		expect(last_error).toMatch(/token/i);
		expect(last_error).not.toContain(TOKEN);
	});

	it("marks a token without access to the repository needs_reconnect (403, no limit headers)", async () => {
		respond(
			() =>
				new HttpResponse(
					'{"message":"Resource not accessible by personal access token"}',
					{ status: 403, headers: limits(4990) },
				),
		);
		await expect(sync()).rejects.toBeInstanceOf(PermanentError);
		expect((await source()).status).toBe("needs_reconnect");
	});

	it("marks a missing repository failing with its name", async () => {
		respond(
			() =>
				new HttpResponse('{"message":"Not Found"}', {
					status: 404,
					headers: limits(4999),
				}),
		);
		await expect(sync()).rejects.toBeInstanceOf(PermanentError);
		expect(requests).toBe(1);
		const { status, last_error } = await source();
		expect(status).toBe("failing");
		expect(last_error).toContain("octo/hub");
	});

	it("leaves server errors retryable: failing, plain error, retried by the client", async () => {
		respond(() => new HttpResponse(null, { status: 502 }));
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(PermanentError);
		expect(err).not.toBeInstanceOf(RateLimited);
		expect(requests).toBe(3);
		expect((await source()).status).toBe("failing");
	});
});
