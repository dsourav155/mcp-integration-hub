import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { VERSION } from "../../src/index.js";
import { setQueueStats } from "../../src/obs/metrics.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { startTcpProxy, type TcpProxy } from "../helpers/tcp-proxy.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

describe("p8 liveness, readiness and status page", () => {
	let db: TestDb;
	let proxy: TcpProxy;
	let proxied: pg.Pool;
	let queueReady = true;

	const app = (pool: pg.Pool = db.pool) =>
		buildApp({
			pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
			status: {
				roles: ["api", "worker"],
				commit: "abc1234",
				queueReady: () => queueReady,
			},
		});

	beforeAll(async () => {
		db = await createTestDb("health");
		await migrate(db.url, "up");
		const url = new URL(db.url);
		proxy = await startTcpProxy({
			host: url.hostname,
			port: Number(url.port || 5432),
		});
		url.hostname = "127.0.0.1";
		url.port = String(proxy.port);
		proxied = new pg.Pool({
			connectionString: url.toString(),
			connectionTimeoutMillis: 5000,
		});
		proxied.on("error", () => {});
	});

	afterAll(async () => {
		await proxied?.end().catch(() => {});
		await proxy?.close();
		await db?.drop();
	});

	beforeEach(async () => {
		queueReady = true;
		await proxy.up();
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'Secret Workspace Name'), ('ws_b', 'B')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_gh1', 'ws_a', 'github', 'healthy', '{"account":"alice-private","repos":["alice/x"]}'),
			 ('src_gh2', 'ws_b', 'github', 'failing', '{"account":"bob","repos":["bob/y"]}'),
			 ('src_cal', 'ws_a', 'gcal', 'needs_reconnect', '{"account":"primary"}')`,
		);
		await db.pool.query(
			`INSERT INTO sync_cursors (source_id, cursor, updated_at)
			 VALUES ('src_gh1', '{}', '2026-12-01T10:00:00Z')`,
		);
	});

	it("/health answers without a key: version, commit, roles and uptime", async () => {
		const res = await app().inject({ url: "/health" });
		expect(res.statusCode).toBe(200);
		expect(res.json()).toMatchObject({
			ok: true,
			data: {
				status: "ok",
				version: VERSION,
				commit: "abc1234",
				roles: ["api", "worker"],
			},
		});
		expect(res.json().data.uptime_s).toBeGreaterThanOrEqual(0);
		expect(res.headers["x-request-id"]).toBeTruthy();
	});

	it("/ready is 200 when the database answers and the queue is up, else 503", async () => {
		const a = app();
		const ok = await a.inject({ url: "/ready" });
		expect(ok.statusCode).toBe(200);
		expect(ok.json().data).toEqual({
			ready: true,
			database: "ok",
			queue: "ok",
		});

		queueReady = false;
		const noQueue = await a.inject({ url: "/ready" });
		expect(noQueue.statusCode).toBe(503);
		expect(noQueue.json()).toMatchObject({
			ok: false,
			error: { code: "UNAVAILABLE", message: "not ready: queue" },
		});
	});

	it("database stopped: /ready turns 503 within 10 s, and 200 again after it comes back", async () => {
		const a = app(proxied);
		expect((await a.inject({ url: "/ready" })).statusCode).toBe(200);

		await proxy.down();
		const downAt = Date.now();
		let status = 200;
		while (status !== 503 && Date.now() - downAt < 10_000) {
			status = (await a.inject({ url: "/ready" })).statusCode;
		}
		expect(status).toBe(503);
		expect(Date.now() - downAt).toBeLessThan(10_000);
		const body = (await a.inject({ url: "/ready" })).json();
		expect(body.error.message).toBe("not ready: database");
		// Nothing about the database leaks into the answer.
		expect(JSON.stringify(body)).not.toMatch(
			/ECONNREFUSED|127\.0\.0\.1|5432|password/i,
		);

		await proxy.up();
		const upAt = Date.now();
		while (status !== 200 && Date.now() - upAt < 10_000) {
			status = (await a.inject({ url: "/ready" })).statusCode;
			if (status !== 200) await new Promise((r) => setTimeout(r, 100));
		}
		expect(status).toBe(200);
	}, 30_000);

	it("a hanging database fails the check after about a second instead of hanging the probe", async () => {
		const a = app(proxied);
		await proxy.blackhole();
		const started = Date.now();
		const res = await a.inject({ url: "/ready" });
		const took = Date.now() - started;
		expect(res.statusCode).toBe(503);
		expect(took).toBeGreaterThanOrEqual(900);
		expect(took).toBeLessThan(2500);
	}, 15_000);

	it("/ is a static status page: counts and times only, no names or ids, no scripts", async () => {
		setQueueStats(async () => [{ queue: "sync.github", queued: 4, dead: 1 }]);
		try {
			const res = await app().inject({ url: "/" });
			expect(res.statusCode).toBe(200);
			expect(res.headers["content-type"]).toMatch(/^text\/html/);
			const csp = String(res.headers["content-security-policy"]);
			expect(csp).toMatch(/default-src 'self'/);
			expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
			const html = res.body;
			expect(html).not.toMatch(/<script/i);
			expect(html).toContain(VERSION);
			expect(html).toContain("abc1234");
			// Per kind and status: github healthy 1, github failing 1, gcal needs_reconnect 1.
			expect(html).toMatch(/github[\s\S]*healthy[\s\S]*1/);
			expect(html).toMatch(/needs_reconnect/);
			expect(html).toContain("2026-12-01T10:00:00");
			expect(html).toMatch(/sync\.github[\s\S]*4[\s\S]*1/);
			for (const secret of [
				"Secret Workspace Name",
				"ws_a",
				"src_gh1",
				"alice-private",
				"alice/x",
			]) {
				expect(html, secret).not.toContain(secret);
			}
		} finally {
			setQueueStats(undefined);
		}
	});
});
