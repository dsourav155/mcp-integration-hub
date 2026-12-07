import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import {
	createKey,
	revokeKey,
	SCOPES,
	type Scope,
} from "../../src/api/keys.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

describe("p6 API keys and scopes on every route", () => {
	let db: TestDb;
	const app = () =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: "fixture-client.apps.googleusercontent.com",
			googleClientSecret: () => "fixture-secret",
		});

	const call = (
		a: ReturnType<typeof app>,
		route: { method: string; url: string },
		key?: string,
	) =>
		a.inject({
			method: route.method as "GET",
			// Path parameters get a harmless value.
			url: route.url.replace(/:(\w+)/g, "x$1"),
			headers: key ? { authorization: `Bearer ${key}` } : {},
		});

	async function audits() {
		const { rows } = await db.pool.query(
			"SELECT actor, action, target, result FROM audit_log WHERE action = 'auth.failed' ORDER BY id",
		);
		return rows;
	}

	beforeAll(async () => {
		db = await createTestDb("apiauth");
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

	it("every route is either public or requires a known scope", async () => {
		const a = app();
		await a.ready();
		expect(a.routeTable.length).toBeGreaterThan(0);
		for (const r of a.routeTable) {
			const ok =
				r.public || (SCOPES as readonly string[]).includes(r.scope ?? "");
			expect(ok, `${r.method} ${r.url}`).toBe(true);
		}
		// A route that says neither can't even be registered.
		expect(() => app().get("/v1/forgot-to-say", async () => ({}))).toThrow(
			/must declare a scope or be marked public/,
		);
	});

	it("route × scope matrix: no key 401, missing scope 403, right scope passes auth", async () => {
		const a = app();
		await a.ready();
		const keys = Object.fromEntries(
			await Promise.all(
				SCOPES.map(async (s) => [
					s,
					(await createKey(db.pool, "ws_a", [s])).key,
				]),
			),
		) as Record<Scope, string>;

		const guarded = a.routeTable.filter(
			(r) => !r.public && r.method !== "HEAD",
		);
		expect(guarded.length).toBeGreaterThan(0);
		for (const route of guarded) {
			const name = `${route.method} ${route.url}`;
			expect((await call(a, route)).statusCode, `${name} without a key`).toBe(
				401,
			);
			for (const scope of SCOPES) {
				const res = await call(a, route, keys[scope]);
				if (scope === route.scope) {
					expect([401, 403], `${name} with ${scope}`).not.toContain(
						res.statusCode,
					);
				} else {
					expect(res.statusCode, `${name} with ${scope}`).toBe(403);
					expect(res.json().error.code).toBe("FORBIDDEN");
				}
			}
		}
	});

	it("public routes work without a key, and the public list is exactly what's intended", async () => {
		const a = app();
		await a.ready();
		const publicRoutes = a.routeTable.filter((r) => r.public);
		// Public means: Google's OAuth redirect, the spec, the docs pages, and
		// the probes and status page (counts only, no workspace data).
		// No API route may ever be public.
		const allowed = (url: string) =>
			url === "/oauth/google/callback" ||
			url === "/openapi.json" ||
			url === "/docs" ||
			url.startsWith("/docs/") ||
			url === "/health" ||
			url === "/ready" ||
			url === "/";
		for (const route of publicRoutes) {
			expect(allowed(route.url), `${route.method} ${route.url}`).toBe(true);
		}
		expect(publicRoutes.map((r) => `${r.method} ${r.url}`)).toEqual(
			expect.arrayContaining([
				"GET /oauth/google/callback",
				"GET /openapi.json",
				"GET /docs",
				"GET /health",
				"GET /ready",
				"GET /",
			]),
		);
		for (const route of publicRoutes) {
			const res = await call(a, route);
			expect(res.statusCode, `${route.method} ${route.url}`).not.toBe(401);
		}
	});

	it("unknown, revoked, malformed and missing keys get the identical 401", async () => {
		const a = app();
		const { key, prefix } = await createKey(db.pool, "ws_a", ["admin"]);
		const revoked = await createKey(db.pool, "ws_a", ["admin"]);
		await revokeKey(db.pool, revoked.prefix);
		const route = { method: "POST", url: "/v1/connect/google" };

		const bodies: unknown[] = [];
		for (const header of [
			undefined,
			`Bearer ${revoked.key}`,
			`Bearer hub_ZZZZZZZZ_${key.slice(13)}`,
			`Bearer ${key.slice(0, -1)}`,
			"Bearer nonsense",
			`Basic ${key}`,
		]) {
			const res = await a.inject({
				method: "POST",
				url: route.url,
				headers: header ? { authorization: header } : {},
			});
			expect(res.statusCode).toBe(401);
			const { request_id, ...rest } = res.json();
			expect(request_id).toBe(res.headers["x-request-id"]);
			bodies.push(rest);
			expect(res.body).not.toContain(key.slice(13));
		}
		expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
		expect(bodies[0]).toEqual({
			ok: false,
			data: null,
			error: {
				code: "UNAUTHENTICATED",
				message: "a valid API key is required",
			},
		});
		// A good key still works afterwards.
		const good = await a.inject({
			method: "POST",
			url: route.url,
			headers: { authorization: `Bearer ${key}` },
		});
		expect(good.statusCode).toBe(200);
		expect(prefix).toHaveLength(8);
	});

	it("audits every refusal by key prefix (or unknown), never with the secret", async () => {
		const a = app();
		const reader = await createKey(db.pool, "ws_a", ["read"]);
		await a.inject({ method: "POST", url: "/v1/connect/google" });
		await a.inject({
			method: "POST",
			url: "/v1/connect/google",
			headers: { authorization: `Bearer ${reader.key}` },
		});
		await a.inject({
			method: "POST",
			url: "/v1/connect/google",
			headers: { authorization: `Bearer hub_ZZZZZZZZ_${reader.key.slice(13)}` },
		});
		expect(await audits()).toEqual([
			{
				actor: "unknown",
				action: "auth.failed",
				target: "/v1/connect/google",
				result: "denied",
			},
			{
				actor: reader.prefix,
				action: "auth.failed",
				target: "/v1/connect/google",
				result: "forbidden",
			},
			{
				actor: "ZZZZZZZZ",
				action: "auth.failed",
				target: "/v1/connect/google",
				result: "denied",
			},
		]);
		const { rows } = await db.pool.query("SELECT * FROM audit_log");
		expect(JSON.stringify(rows)).not.toContain(reader.key.slice(13));
	});

	it("unknown routes still answer 404 without a key", async () => {
		const res = await app().inject({ url: "/v1/nope" });
		expect(res.statusCode).toBe(404);
	});

	it("the old connect-token start route is gone", async () => {
		const res = await app().inject({
			url: "/oauth/google/start?token=hubct_x",
		});
		expect(res.statusCode).toBe(404);
	});
});
