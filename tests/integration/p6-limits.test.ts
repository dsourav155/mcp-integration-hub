import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey } from "../../src/api/keys.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

describe("p6 rate limits and security headers", () => {
	let db: TestDb;
	const app = () =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: "fixture-client.apps.googleusercontent.com",
			googleClientSecret: () => "fixture-secret",
		});

	const as = (key: string, ip = "203.0.113.7") => ({
		url: "/v1/sources",
		remoteAddress: ip,
		headers: { authorization: `Bearer ${key}` },
	});

	async function auditCount() {
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.failed'",
		);
		return rows[0].n as number;
	}

	beforeAll(async () => {
		db = await createTestDb("apilimits");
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
	});

	it("allows 120 requests a minute per key; the 121st gets a 429 envelope with Retry-After", async () => {
		const a = app();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		for (let i = 0; i < 120; i++) {
			const res = await a.inject(as(key));
			expect(res.statusCode, `request ${i + 1}`).toBe(200);
		}
		const limited = await a.inject(as(key));
		expect(limited.statusCode).toBe(429);
		expect(limited.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "RATE_LIMITED" },
		});
		const retryAfter = Number(limited.headers["retry-after"]);
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(60);
		expect(limited.json().request_id).toBe(limited.headers["x-request-id"]);
	});

	it("counts per key, not per address: another key keeps working", async () => {
		const a = app();
		const first = await createKey(db.pool, "ws_a", ["read"]);
		const second = await createKey(db.pool, "ws_a", ["read"]);
		for (let i = 0; i < 121; i++) await a.inject(as(first.key));
		expect((await a.inject(as(first.key))).statusCode).toBe(429);
		expect((await a.inject(as(second.key))).statusCode).toBe(200);
	});

	it("limits public routes per IP address", async () => {
		const a = app();
		const hit = (ip: string) =>
			a.inject({ url: "/oauth/google/callback", remoteAddress: ip });
		for (let i = 0; i < 120; i++) {
			expect((await hit("198.51.100.1")).statusCode).toBe(422);
		}
		expect((await hit("198.51.100.1")).statusCode).toBe(429);
		expect((await hit("198.51.100.2")).statusCode).toBe(422);
	});

	it("stops checking keys from an address after 30 failures a minute, without more database work", async () => {
		const a = app();
		const bad = `hub_ZZZZZZZZ_${"a".repeat(32)}`;
		for (let i = 0; i < 30; i++) {
			expect((await a.inject(as(bad, "192.0.2.9"))).statusCode).toBe(401);
		}
		expect(await auditCount()).toBe(30);
		for (let i = 0; i < 5; i++) {
			const res = await a.inject(as(bad, "192.0.2.9"));
			expect(res.statusCode).toBe(429);
			expect(res.json().error.code).toBe("RATE_LIMITED");
			expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
		}
		expect(await auditCount()).toBe(30);
		// Another address is unaffected.
		expect((await a.inject(as(bad, "192.0.2.10"))).statusCode).toBe(401);
	});

	it("sends security headers on every response, success or error, and no CORS", async () => {
		const a = app();
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const responses = [
			await a.inject(as(key)),
			await a.inject({ url: "/v1/sources" }),
			await a.inject({
				url: "/v1/nope",
				headers: { origin: "https://evil.example" },
			}),
			await a.inject({
				method: "OPTIONS",
				url: "/v1/sources",
				headers: {
					origin: "https://evil.example",
					"access-control-request-method": "GET",
				},
			}),
		];
		for (const res of responses) {
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
			expect(res.headers["content-security-policy"]).toContain(
				"default-src 'none'",
			);
			expect(res.headers["content-security-policy"]).toContain(
				"frame-ancestors 'none'",
			);
			expect(res.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
			expect(res.headers["referrer-policy"]).toBe("no-referrer");
			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
			expect(res.headers["x-powered-by"]).toBeUndefined();
		}
	});
});
