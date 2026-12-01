import { Writable } from "node:stream";
import { delay, HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
	createHttpClient,
	PayloadTooLarge,
	RateLimited,
	USER_AGENT,
} from "../../src/http/client.js";
import { createLogger } from "../../src/log.js";
import { useMockServer } from "../helpers/msw.js";

const URL_ = "https://api.example.com/repos/o/r/issues";
const NOW = Date.parse("2026-12-01T12:00:00Z");

// Sleeps are recorded instead of waited, so retry timing is exact and fast.
function client(overrides: Parameters<typeof createHttpClient>[0] = {}) {
	const sleeps: number[] = [];
	const request = createHttpClient({
		sleep: async (ms) => void sleeps.push(ms),
		now: () => NOW,
		random: () => 0.5,
		...overrides,
	});
	return { request, sleeps };
}

// Serves the given responses in order, one per request, and counts requests.
function sequence(...responses: (() => Response | Promise<Response>)[]) {
	let calls = 0;
	const handler = http.get(URL_, () => {
		const next = responses[Math.min(calls, responses.length - 1)];
		calls++;
		return next?.();
	});
	return { handler, calls: () => calls };
}

const status =
	(code: number, headers: Record<string, string> = {}) =>
	() =>
		new HttpResponse(null, { status: code, headers });
const ok = () => HttpResponse.json({ ok: true });

describe("p2 resilient HTTP client", () => {
	const server = useMockServer();

	it("retries 502, 502 then succeeds on the third attempt with backoff", async () => {
		const s = sequence(status(502), status(502), ok);
		server.use(s.handler);
		const { request, sleeps } = client();
		const res = await request(URL_);
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body.toString("utf8"))).toEqual({ ok: true });
		expect(s.calls()).toBe(3);
		// 500 ms × 2^n, with random() = 0.5 sitting in the middle of ±20 %.
		expect(sleeps).toEqual([500, 1000]);
	});

	it("keeps backoff within ±20 %", async () => {
		const s = sequence(status(503), status(503), ok);
		server.use(s.handler);
		const low = client({ random: () => 0 });
		await low.request(URL_);
		expect(low.sleeps).toEqual([400, 800]);
	});

	it("returns the last response after 3 failed attempts", async () => {
		const s = sequence(status(502));
		server.use(s.handler);
		const { request } = client();
		expect((await request(URL_)).status).toBe(502);
		expect(s.calls()).toBe(3);
	});

	it("does not retry a 404", async () => {
		const s = sequence(status(404));
		server.use(s.handler);
		const { request, sleeps } = client();
		expect((await request(URL_)).status).toBe(404);
		expect(s.calls()).toBe(1);
		expect(sleeps).toEqual([]);
	});

	it("waits exactly Retry-After seconds on 429", async () => {
		const s = sequence(status(429, { "retry-after": "2" }), ok);
		server.use(s.handler);
		const { request, sleeps } = client();
		expect((await request(URL_)).status).toBe(200);
		expect(sleeps).toEqual([2_000]);
	});

	it("understands Retry-After as an HTTP date", async () => {
		const at = new Date(NOW + 5_000).toUTCString();
		const s = sequence(status(503, { "retry-after": at }), ok);
		server.use(s.handler);
		const { request, sleeps } = client();
		await request(URL_);
		expect(sleeps).toEqual([5_000]);
	});

	it("waits until X-RateLimit-Reset on 429 without Retry-After", async () => {
		const reset = String(Math.floor(NOW / 1000) + 30);
		const s = sequence(status(429, { "x-ratelimit-reset": reset }), ok);
		server.use(s.handler);
		const { request, sleeps } = client();
		await request(URL_);
		expect(sleeps).toEqual([30_000]);
	});

	it("throws RateLimited instead of sleeping for a wait over 60 s", async () => {
		const s = sequence(status(429, { "retry-after": "120" }));
		server.use(s.handler);
		const { request, sleeps } = client();
		const err = await request(URL_).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(RateLimited);
		expect((err as RateLimited).retryAt.getTime()).toBe(NOW + 120_000);
		expect(s.calls()).toBe(1);
		expect(sleeps).toEqual([]);
	});

	it("rejects a body over the byte cap", async () => {
		const big = new Uint8Array(6 * 1024 * 1024);
		server.use(
			http.get(
				URL_,
				() =>
					new HttpResponse(big, {
						headers: { "content-length": String(big.byteLength) },
					}),
			),
		);
		const { request } = client();
		await expect(request(URL_)).rejects.toBeInstanceOf(PayloadTooLarge);
	});

	it("rejects an oversized body even without a Content-Length header", async () => {
		server.use(
			http.get(URL_, () => {
				const chunk = new Uint8Array(1024 * 1024);
				let sent = 0;
				const stream = new ReadableStream({
					pull(c) {
						if (sent++ < 6) c.enqueue(chunk);
						else c.close();
					},
				});
				return new HttpResponse(stream);
			}),
		);
		const { request } = client();
		await expect(request(URL_)).rejects.toBeInstanceOf(PayloadTooLarge);
	});

	it("times out a slow response, retrying before giving up", async () => {
		let calls = 0;
		server.use(
			http.get(URL_, async () => {
				calls++;
				await delay(500);
				return ok();
			}),
		);
		const { request } = client();
		const err = await request(URL_, { timeoutMs: 50 }).catch((e) => e);
		expect((err as Error).name).toBe("TimeoutError");
		expect(calls).toBe(3);
	});

	it("retries a network error, then throws it", async () => {
		const s = sequence(() => HttpResponse.error());
		server.use(s.handler);
		const { request } = client();
		await expect(request(URL_)).rejects.toThrow();
		expect(s.calls()).toBe(3);
	});

	it("sends a fixed User-Agent and the caller's headers", async () => {
		let seen: Headers | undefined;
		server.use(
			http.get(URL_, ({ request }) => {
				seen = request.headers;
				return ok();
			}),
		);
		const { request } = client();
		await request(URL_, { headers: { accept: "application/json" } });
		expect(seen?.get("user-agent")).toBe(USER_AGENT);
		expect(USER_AGENT).toMatch(
			/^mcp-integration-hub\/\d+\.\d+\.\d+ \(\+https:\/\//,
		);
		expect(seen?.get("accept")).toBe("application/json");
	});

	it("logs retries without auth headers, tokens or query strings", async () => {
		const lines: string[] = [];
		const stream = new Writable({
			write(chunk, _enc, cb) {
				lines.push(chunk.toString());
				cb();
			},
		});
		const s = sequence(status(502), ok);
		server.use(s.handler);
		const { request } = client({
			logger: createLogger({ level: "debug" }, stream),
		});
		await request(`${URL_}?access_token=QQQ999`, {
			headers: { authorization: "Bearer ZZZ888" },
		});
		const out = lines.join("");
		expect(out).toContain("retrying");
		expect(out).toContain("/repos/o/r/issues");
		expect(out).not.toContain("ZZZ888");
		expect(out).not.toContain("QQQ999");
		expect(out.toLowerCase()).not.toContain("authorization");
	});
});
