import { randomBytes } from "node:crypto";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey } from "../../src/api/keys.js";
import { runSync } from "../../src/connectors/run.js";
import type { Connector } from "../../src/connectors/types.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient, RateLimited } from "../../src/http/client.js";
import { createSafeFetch } from "../../src/http/ssrf.js";
import { registry, setQueueStats } from "../../src/obs/metrics.js";
import {
	createBoss,
	enqueue,
	ensureQueues,
	work,
} from "../../src/queue/boss.js";
import { PermanentError } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { useMockServer } from "../helpers/msw.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

// The value of one series in the exposition text, 0 if absent.
function value(
	text: string,
	name: string,
	labels: Record<string, string> = {},
) {
	for (const line of text.split("\n")) {
		if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
		const match = line.match(/^([^{ ]+)(?:\{([^}]*)\})? (\S+)$/);
		if (!match || match[1] !== name) continue;
		const got = Object.fromEntries(
			[...(match[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((m) => [
				m[1],
				m[2],
			]),
		);
		if (Object.entries(labels).every(([k, v]) => got[k] === v)) {
			return Number(match[3]);
		}
	}
	return 0;
}

const scrape = () => registry.metrics();

function connector(
	kind: "github" | "gcal" | "crawl",
	run: Connector<unknown>["sync"],
): Connector<unknown> {
	return { kind, sync: run };
}

describe("p8 Prometheus metrics", () => {
	let db: TestDb;
	const server = useMockServer();

	const app = () =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
		});

	beforeAll(async () => {
		db = await createTestDb("metrics");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'Personal Workspace Of Alice')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_gh', 'ws_a', 'github', 'healthy', '{"account":"alice","repos":["alice/private"]}')`,
		);
		await saveCredential(
			db.pool,
			cipher,
			"ws_a",
			"src_gh",
			"ghp_metricsFixtureToken",
		);
	});

	it("serves /metrics only to an admin key, as Prometheus text with every documented metric", async () => {
		const a = app();
		const { key: admin } = await createKey(db.pool, "ws_a", ["admin"]);
		const { key: read } = await createKey(db.pool, "ws_a", ["read"]);
		expect((await a.inject({ url: "/metrics" })).statusCode).toBe(401);
		expect(
			(
				await a.inject({
					url: "/metrics",
					headers: { authorization: `Bearer ${read}` },
				})
			).statusCode,
		).toBe(403);
		const res = await a.inject({
			url: "/metrics",
			headers: { authorization: `Bearer ${admin}` },
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toMatch(/^text\/plain/);
		for (const name of [
			"hub_http_server_duration_seconds",
			"hub_sync_duration_seconds",
			"hub_items_upserted_total",
			"hub_jobs_total",
			"hub_queue_depth",
			"hub_dead_letters",
			"hub_provider_rate_limited_total",
			"hub_http_requests_total",
			"hub_process_cpu_seconds_total",
		]) {
			expect(res.body, name).toContain(`# TYPE ${name}`);
		}
	});

	it("counts API requests by route pattern and status, including a 429", async () => {
		const a = app();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const before = await scrape();
		const auth = { authorization: `Bearer ${key}` };
		await a.inject({ url: "/v1/items/it_nope", headers: auth });
		let limited = 0;
		for (let i = 0; i < 130 && limited === 0; i++) {
			const res = await a.inject({ url: "/v1/sources", headers: auth });
			if (res.statusCode === 429) limited++;
		}
		expect(limited).toBe(1);
		const after = await scrape();
		const series = (route: string, status: string) =>
			value(after, "hub_http_server_duration_seconds_count", {
				route,
				status,
			}) -
			value(before, "hub_http_server_duration_seconds_count", {
				route,
				status,
			});
		expect(series("/v1/items/:id", "404")).toBe(1);
		// The limit is 120 per key across routes; the 404 above used one.
		expect(series("/v1/sources", "200")).toBe(119);
		expect(series("/v1/sources", "429")).toBe(1);
		// Never the raw URL: ids would make the label set unbounded.
		expect(after).not.toContain("it_nope");
	});

	it("records a sync's duration, result and stored items, labelled by source kind", async () => {
		const before = await scrape();
		await runSync({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_gh",
			connector: connector("github", async (_ctx, emit) => {
				await emit(
					[
						{
							naturalKey: "alice/private#1",
							kind: "issue",
							title: "a",
							updatedAt: new Date(),
						},
						{
							naturalKey: "alice/private#2",
							kind: "issue",
							title: "b",
							updatedAt: new Date(),
						},
					],
					{ at: 1 },
				);
			}),
		});
		await expect(
			runSync({
				pool: db.pool,
				cipher,
				workspaceId: "ws_a",
				sourceId: "src_gh",
				connector: connector("github", async () => {
					throw new RateLimited(new Date(Date.now() + 60_000));
				}),
			}),
		).rejects.toBeInstanceOf(RateLimited);
		await expect(
			runSync({
				pool: db.pool,
				cipher,
				workspaceId: "ws_a",
				sourceId: "src_gh",
				connector: connector("github", async () => {
					throw new Error("boom");
				}),
			}),
		).rejects.toThrow("boom");

		const after = await scrape();
		const delta = (name: string, labels: Record<string, string>) =>
			value(after, name, labels) - value(before, name, labels);
		expect(
			delta("hub_sync_duration_seconds_count", {
				kind: "github",
				result: "ok",
			}),
		).toBe(1);
		expect(
			delta("hub_sync_duration_seconds_count", {
				kind: "github",
				result: "rate_limited",
			}),
		).toBe(1);
		expect(
			delta("hub_sync_duration_seconds_count", {
				kind: "github",
				result: "error",
			}),
		).toBe(1);
		expect(
			delta("hub_items_upserted_total", { kind: "github", change: "created" }),
		).toBe(2);
		expect(
			delta("hub_provider_rate_limited_total", { provider: "github" }),
		).toBe(1);
	});

	it("counts outgoing requests by known host, and folds unknown hosts into 'other'", async () => {
		server.use(
			http.get("https://api.github.com/user", () =>
				HttpResponse.json({}, { status: 200 }),
			),
			http.get("https://unlisted-host.example/private/path", () =>
				HttpResponse.text("x", { status: 404 }),
			),
		);
		const request = createHttpClient({ sleep: async () => {} });
		const before = await scrape();
		await request("https://api.github.com/user");
		await request("https://unlisted-host.example/private/path");
		const after = await scrape();
		const delta = (labels: Record<string, string>) =>
			value(after, "hub_http_requests_total", labels) -
			value(before, "hub_http_requests_total", labels);
		expect(delta({ host: "api.github.com", status: "200" })).toBe(1);
		expect(delta({ host: "other", status: "404" })).toBe(1);
		expect(after).not.toContain("unlisted-host");
	});

	it("counts crawler fetches, with allow-listed hosts as their own label", async () => {
		const safeFetch = createSafeFetch({
			allowList: [{ url: "https://feeds.metrics-test.example/rss.xml" }],
			lookup: async () => [{ address: "93.184.216.34", family: 4 }],
			transport: async () => ({
				status: 304,
				headers: new Headers(),
				body: Buffer.alloc(0),
			}),
		});
		const before = await scrape();
		await safeFetch("https://feeds.metrics-test.example/rss.xml");
		const after = await scrape();
		const labels = { host: "feeds.metrics-test.example", status: "304" };
		expect(
			value(after, "hub_http_requests_total", labels) -
				value(before, "hub_http_requests_total", labels),
		).toBe(1);
	});

	it("counts finished jobs by queue and state", async () => {
		const boss = createBoss(db.url);
		await boss.start();
		try {
			await ensureQueues(boss, { retryLimit: 0 });
			const before = await scrape();
			const outcomes = ["ok", "permanent", "fail"];
			await work(boss, "inbox.process", async (data) => {
				const outcome = outcomes[data.inboxId];
				if (outcome === "permanent") throw new PermanentError("gone");
				if (outcome === "fail") throw new Error("boom");
			});
			for (const inboxId of [0, 1, 2]) {
				await enqueue(boss, "inbox.process", { inboxId });
			}
			const delta = async (state: string) =>
				value(await scrape(), "hub_jobs_total", {
					queue: "inbox.process",
					state,
				}) - value(before, "hub_jobs_total", { queue: "inbox.process", state });
			const until = Date.now() + 15000;
			while (Date.now() < until && (await delta("failed")) < 1) {
				await new Promise((r) => setTimeout(r, 100));
			}
			expect(await delta("completed")).toBe(1);
			expect(await delta("permanent")).toBe(1);
			expect(await delta("failed")).toBe(1);
		} finally {
			await boss.stop({ graceful: false });
		}
	}, 20000);

	it("reports queue depth and dead letters from the queue at scrape time", async () => {
		setQueueStats(async () => [
			{ queue: "sync.github", queued: 3, dead: 1 },
			{ queue: "sync.crawl", queued: 0, dead: 0 },
		]);
		try {
			const text = await scrape();
			expect(value(text, "hub_queue_depth", { queue: "sync.github" })).toBe(3);
			expect(value(text, "hub_dead_letters", { queue: "sync.github" })).toBe(1);
			expect(value(text, "hub_queue_depth", { queue: "sync.crawl" })).toBe(0);
		} finally {
			setQueueStats(undefined);
		}
	});

	it("keeps every label value bounded and free of names, ids, accounts and URLs", async () => {
		const text = await scrape();
		const values = [...text.matchAll(/(\w+)="([^"]*)"/g)].map(
			(m) => `${m[1]}=${m[2]}`,
		);
		expect(values.length).toBeGreaterThan(0);
		for (const v of values) {
			expect(v).not.toMatch(/ws_|src_|alice|Alice|\?|@|[0-9A-HJKMNP-TV-Z]{26}/);
		}
		const labelNames = new Set(values.map((v) => v.split("=")[0]));
		for (const name of labelNames) {
			expect([
				"route",
				"status",
				"kind",
				"result",
				"change",
				"queue",
				"state",
				"provider",
				"host",
				"le",
				"version",
				"major",
				"minor",
				"patch",
				"space",
				"type",
				"kind",
			]).toContain(name);
		}
	});
});
