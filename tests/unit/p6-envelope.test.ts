import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../../src/api/app.js";
import { createCipher } from "../../src/core/crypto.js";
import {
	ApiError,
	ERROR_STATUS,
	type ErrorCode,
	parse,
} from "../../src/core/errors.js";
import { createLogger } from "../../src/log.js";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
// Test routes declare their access like real ones; these need no key.
const PUBLIC = { config: { public: true } };

function setup() {
	const lines: Record<string, unknown>[] = [];
	const logger = createLogger(
		{ level: "debug" },
		new Writable({
			write(chunk, _enc, cb) {
				lines.push(JSON.parse(chunk.toString()));
				cb();
			},
		}),
	);
	// Never connected: nothing in these tests reaches the database.
	const pool = new pg.Pool({ connectionString: "postgres://x@127.0.0.1:1/x" });
	const app = buildApp({
		pool,
		cipher: createCipher([{ kid: "k1", key: randomBytes(32) }]),
		publicUrl: "http://localhost:8080",
		googleClientId: undefined,
		logger,
	});
	return { app, lines };
}

describe("p6 response envelope, errors and request ids", () => {
	it("maps every error code to its HTTP status, inside the envelope", async () => {
		const { app } = setup();
		app.get<{ Params: { code: ErrorCode } }>(
			"/t/:code",
			PUBLIC,
			async (req) => {
				throw new ApiError(req.params.code, `failed with ${req.params.code}`);
			},
		);
		const expected: Record<ErrorCode, number> = {
			VALIDATION_ERROR: 422,
			UNAUTHENTICATED: 401,
			FORBIDDEN: 403,
			NOT_FOUND: 404,
			CONFLICT: 409,
			PAYLOAD_TOO_LARGE: 413,
			RATE_LIMITED: 429,
			UPSTREAM_ERROR: 502,
			UNAVAILABLE: 503,
			INTERNAL_ERROR: 500,
		};
		expect(ERROR_STATUS).toEqual(expected);
		for (const [code, status] of Object.entries(expected)) {
			const res = await app.inject({ url: `/t/${code}` });
			expect(res.statusCode, code).toBe(status);
			const body = res.json();
			expect(body).toEqual({
				ok: false,
				data: null,
				error: { code, message: `failed with ${code}` },
				request_id: res.headers["x-request-id"],
			});
		}
	});

	it("sends Retry-After with RATE_LIMITED", async () => {
		const { app } = setup();
		app.get("/t", PUBLIC, async () => {
			throw new ApiError("RATE_LIMITED", "slow down", {
				retryAfterSeconds: 17,
			});
		});
		const res = await app.inject({ url: "/t" });
		expect(res.statusCode).toBe(429);
		expect(res.headers["retry-after"]).toBe("17");
	});

	it("wraps successful data in the envelope", async () => {
		const { app } = setup();
		app.get("/t", PUBLIC, async (_req, reply) =>
			reply.envelope({ hello: "world" }),
		);
		const res = await app.inject({ url: "/t" });
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toMatch(/^application\/json/);
		expect(res.json()).toEqual({
			ok: true,
			data: { hello: "world" },
			error: null,
			request_id: res.headers["x-request-id"],
		});
	});

	it("turns an unexpected error into a generic 500: no message, no stack, logged with the request id", async () => {
		const { app, lines } = setup();
		app.get("/t", PUBLIC, async () => {
			const err = new Error('relation "api_keys_secret" does not exist');
			Object.assign(err, {
				code: "42P01",
				detail: "SELECT secret FROM api_keys",
			});
			throw err;
		});
		const res = await app.inject({ url: "/t" });
		expect(res.statusCode).toBe(500);
		expect(res.json().error).toEqual({
			code: "INTERNAL_ERROR",
			message: "internal error",
		});
		for (const leak of ["relation", "api_keys", "42P01", "at ", ".ts:"]) {
			expect(res.body).not.toContain(leak);
		}
		const logged = lines.find((l) => l.msg === "unhandled error");
		expect(logged?.request_id).toBe(res.headers["x-request-id"]);
		expect(JSON.stringify(logged)).toContain("api_keys_secret");
	});

	it("answers unknown routes with NOT_FOUND in the envelope", async () => {
		const { app } = setup();
		const res = await app.inject({ url: "/v1/nope?token=abc" });
		expect(res.statusCode).toBe(404);
		expect(res.json()).toMatchObject({
			ok: false,
			error: { code: "NOT_FOUND" },
		});
		expect(res.body).not.toContain("abc");
	});

	it("caps request bodies at 64 KB and refuses malformed JSON", async () => {
		const { app } = setup();
		app.post("/t", PUBLIC, async (_req, reply) =>
			reply.envelope({ got: true }),
		);
		const big = await app.inject({
			method: "POST",
			url: "/t",
			headers: { "content-type": "application/json" },
			payload: JSON.stringify({ x: "a".repeat(64 * 1024) }),
		});
		expect(big.statusCode).toBe(413);
		expect(big.json().error.code).toBe("PAYLOAD_TOO_LARGE");

		const broken = await app.inject({
			method: "POST",
			url: "/t",
			headers: { "content-type": "application/json" },
			payload: '{"x": ',
		});
		expect(broken.statusCode).toBe(422);
		expect(broken.json().error.code).toBe("VALIDATION_ERROR");
	});

	it("reports zod validation failures as VALIDATION_ERROR with details", async () => {
		const { app } = setup();
		const Query = z.object({ limit: z.coerce.number().int().max(100) });
		app.get("/t", PUBLIC, async (req, reply) =>
			reply.envelope(parse(Query, req.query)),
		);
		const bad = await app.inject({ url: "/t?limit=500" });
		expect(bad.statusCode).toBe(422);
		expect(bad.json().error).toMatchObject({
			code: "VALIDATION_ERROR",
			details: [{ path: "limit" }],
		});
		const good = await app.inject({ url: "/t?limit=5" });
		expect(good.json().data).toEqual({ limit: 5 });
	});

	it("echoes a well-formed X-Request-Id, and replaces a bad one with a ULID", async () => {
		const { app } = setup();
		const kept = await app.inject({
			url: "/nope",
			headers: { "x-request-id": "trace-123_abc.4" },
		});
		expect(kept.headers["x-request-id"]).toBe("trace-123_abc.4");
		expect(kept.json().request_id).toBe("trace-123_abc.4");

		for (const bad of ["a".repeat(65), "evil\nInjected: header", "<script>"]) {
			const res = await app.inject({
				url: "/nope",
				headers: { "x-request-id": bad },
			});
			expect(res.headers["x-request-id"]).toMatch(ULID);
		}
		const fresh = await app.inject({ url: "/nope" });
		expect(fresh.headers["x-request-id"]).toMatch(ULID);
	});

	it("writes one access log line per request: route pattern, status, time, request id, no query", async () => {
		const { app, lines } = setup();
		app.get("/t/:id", PUBLIC, async (_req, reply) => reply.envelope({}));
		const res = await app.inject({ url: "/t/42?token=hubct_secret" });
		const access = lines.filter((l) => l.msg === "request");
		expect(access).toHaveLength(1);
		expect(access[0]).toMatchObject({
			method: "GET",
			route: "/t/:id",
			status: 200,
			request_id: res.headers["x-request-id"],
		});
		expect(typeof access[0]?.ms).toBe("number");
		expect(JSON.stringify(lines)).not.toContain("hubct_secret");
		expect(JSON.stringify(lines)).not.toContain("/t/42");
	});
});
