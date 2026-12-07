import { randomBytes } from "node:crypto";
import {
	InMemorySpanExporter,
	type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTracing, type Tracing } from "../../src/obs/tracing.js";

// Tracing must start before pg and Fastify are loaded, so everything else is
// imported dynamically after it.
const exporter = new InMemorySpanExporter();
const tracing = startTracing({ version: "test", exporter }) as Tracing;

const { buildApp } = await import("../../src/api/app.js");
const { createKey } = await import("../../src/api/keys.js");
const { createCipher } = await import("../../src/core/crypto.js");
const { migrate } = await import("../../src/db/migrate.js");
const { createBoss, enqueue, ensureQueues, work } = await import(
	"../../src/queue/boss.js"
);
const { createTestDb } = await import("../helpers/db.js");

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const spans = () => exporter.getFinishedSpans();
const attrs = (s: ReadableSpan) => s.attributes as Record<string, unknown>;

// Is `child` below `ancestor` in the same trace?
function descends(child: ReadableSpan, ancestor: ReadableSpan): boolean {
	const byId = new Map(spans().map((s) => [s.spanContext().spanId, s]));
	let parent = child.parentSpanContext?.spanId;
	while (parent) {
		if (parent === ancestor.spanContext().spanId) return true;
		parent = byId.get(parent)?.parentSpanContext?.spanId;
	}
	return false;
}

async function waitFor<T>(find: () => T | undefined, ms = 5000): Promise<T> {
	const until = Date.now() + ms;
	for (;;) {
		await tracing.flush();
		const found = find();
		if (found) return found;
		if (Date.now() > until) throw new Error("timed out waiting for spans");
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe("p8 OpenTelemetry traces", () => {
	let db: TestDb;

	beforeAll(async () => {
		db = await createTestDb("tracing");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
		await tracing.shutdown();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_a', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub"]}')`,
		);
		exporter.reset();
	});

	async function listen() {
		const app = buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: "fixture-client.apps.googleusercontent.com",
			googleClientSecret: () => "fixture-secret",
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		return { app, base: `http://127.0.0.1:${address.port}` };
	}

	it("one trace spans an API request and its database queries, named by route", async () => {
		const { app, base } = await listen();
		try {
			const { key } = await createKey(db.pool, "ws_a", ["read"]);
			const res = await fetch(`${base}/v1/sources`, {
				headers: { authorization: `Bearer ${key}` },
			});
			expect(res.status).toBe(200);
			const requestId = res.headers.get("x-request-id");

			const server = await waitFor(() =>
				spans().find((s) => s.name === "GET /v1/sources"),
			);
			expect(attrs(server)["http.route"]).toBe("/v1/sources");
			expect(attrs(server)["hub.request_id"]).toBe(requestId);

			const queries = spans().filter(
				(s) =>
					s.instrumentationScope.name.includes("pg") &&
					s.name.startsWith("pg.query"),
			);
			// Key lookup and the sources query, both inside the request's trace.
			expect(queries.length).toBeGreaterThanOrEqual(2);
			for (const q of queries) {
				expect(q.spanContext().traceId).toBe(server.spanContext().traceId);
				expect(descends(q, server)).toBe(true);
			}
		} finally {
			await app.close();
		}
	});

	it("never puts query strings, keys or tokens into span attributes", async () => {
		const { app, base } = await listen();
		try {
			const { key } = await createKey(db.pool, "ws_a", ["read"]);
			await fetch(
				`${base}/oauth/google/callback?state=S3CRET-STATE&code=C0DE-VALUE`,
			);
			await fetch(`${base}/v1/items?limit=5&kind=PRIVATE-KIND`, {
				headers: { authorization: `Bearer ${key}` },
			});
			await waitFor(() => spans().find((s) => s.name === "GET /v1/items"));
			const everything = JSON.stringify(
				spans().map((s) => ({
					name: s.name,
					attributes: s.attributes,
					events: s.events,
				})),
			);
			for (const secret of [
				"S3CRET-STATE",
				"C0DE-VALUE",
				"PRIVATE-KIND",
				key,
				key.slice(13),
			]) {
				expect(everything, secret).not.toContain(secret);
			}
			const callback = spans().find(
				(s) => s.name === "GET /oauth/google/callback",
			);
			expect(callback).toBeDefined();
		} finally {
			await app.close();
		}
	});

	it("wraps each job in a span with job.id, the queue and the source kind", async () => {
		const boss = createBoss(db.url);
		await boss.start();
		try {
			await ensureQueues(boss);
			let ran = false;
			await work(boss, "sync.github", async () => {
				await db.pool.query("SELECT 1 AS inside_job");
				ran = true;
			});
			const jobId = await enqueue(boss, "sync.github", {
				sourceId: "src_a",
				reason: "test",
			});
			const job = await waitFor(
				() => spans().find((s) => s.name === "job sync.github" && ran),
				15000,
			);
			expect(attrs(job)).toMatchObject({
				"job.id": jobId,
				"job.queue": "sync.github",
				"source.kind": "github",
				"source.id": "src_a",
			});
			const inside = spans().find(
				(s) => s.name.startsWith("pg.query") && descends(s, job),
			);
			expect(inside).toBeDefined();
		} finally {
			await boss.stop({ graceful: false });
		}
	});

	it("marks a failed job's span as an error without recording the message", async () => {
		const boss = createBoss(db.url);
		await boss.start();
		try {
			await ensureQueues(boss, { retryLimit: 0 });
			await work(boss, "sync.gcal", async () => {
				throw new Error("refresh_token=SHOULD-NOT-APPEAR failed");
			});
			await enqueue(boss, "sync.gcal", { sourceId: "src_a", reason: "test" });
			const job = await waitFor(
				() => spans().find((s) => s.name === "job sync.gcal"),
				15000,
			);
			expect(job.status.code).toBe(2); // ERROR
			expect(
				JSON.stringify({ s: job.status, e: job.events, a: job.attributes }),
			).not.toContain("SHOULD-NOT-APPEAR");
		} finally {
			await boss.stop({ graceful: false });
		}
	});

	it("groups each outbox relay batch under one span, and stays quiet when idle", async () => {
		const { relayOnce } = await import("../../src/queue/outbox.js");
		const { trace } = await import("@opentelemetry/api");
		const activeDuringPublish: (string | undefined)[] = [];
		const publish = async () => {
			const span = trace.getActiveSpan() as unknown as
				| { name?: string }
				| undefined;
			activeDuringPublish.push(span?.name);
		};
		expect(await relayOnce(db.pool, publish)).toBe(0);
		await tracing.flush();
		expect(spans().filter((s) => s.name === "outbox relay")).toEqual([]);

		await db.pool.query(
			`INSERT INTO outbox (workspace_id, topic, payload) VALUES
			 ('ws_a', 'item.changed', '{"item_id":"it_1"}'),
			 ('ws_a', 'item.changed', '{"item_id":"it_2"}')`,
		);
		expect(await relayOnce(db.pool, publish)).toBe(2);
		const relay = await waitFor(() =>
			spans().find((s) => s.name === "outbox relay"),
		);
		expect(attrs(relay)["outbox.events"]).toBe(2);
		expect(activeDuringPublish).toEqual(["outbox relay", "outbox relay"]);
	});

	it("leaves health probes out of the traces", async () => {
		const { app, base } = await listen();
		try {
			await fetch(`${base}/health`);
			await fetch(`${base}/ready`);
			await fetch(`${base}/openapi.json`);
			await waitFor(() => spans().find((s) => s.name === "GET /openapi.json"));
			expect(spans().filter((s) => /\/(health|ready)/.test(s.name))).toEqual(
				[],
			);
		} finally {
			await app.close();
		}
	});

	it("ignores database polling that isn't part of a request or job", async () => {
		await db.pool.query("SELECT 1 AS background_poll");
		await tracing.flush();
		expect(spans().filter((s) => s.name.startsWith("pg."))).toEqual([]);
	});
});
