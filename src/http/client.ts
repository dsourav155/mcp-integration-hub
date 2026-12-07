import { backoffMs } from "../core/backoff.js";
import { VERSION } from "../index.js";
import type { Logger } from "../log.js";
import { countRequest } from "../obs/metrics.js";

export const USER_AGENT = `mcp-integration-hub/${VERSION} (+https://github.com/dsourav155/mcp-integration-hub)`;

const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
// Longer waits are handed back to the job queue instead of holding a worker.
const MAX_WAIT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const BACKOFF = { baseMs: 500, maxMs: 30_000 };

export class PayloadTooLarge extends Error {
	constructor(limit: number) {
		super(`response body exceeds ${limit} bytes`);
		this.name = "PayloadTooLarge";
	}
}

export class RateLimited extends Error {
	constructor(readonly retryAt: Date) {
		super(`rate limited until ${retryAt.toISOString()}`);
		this.name = "RateLimited";
	}
}

export interface HttpResponse {
	status: number;
	headers: Headers;
	body: Buffer;
}

export interface RequestOptions {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	timeoutMs?: number;
	maxBytes?: number;
}

export interface HttpClientDeps {
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	random?: () => number;
	logger?: Logger;
}

export type HttpRequest = (
	url: string,
	options?: RequestOptions,
) => Promise<HttpResponse>;

// How long the server asked us to wait, if it said: Retry-After in seconds
// or as an HTTP date, else the X-RateLimit-Reset epoch second.
function serverWaitMs(headers: Headers, now: number): number | undefined {
	const retryAfter = headers.get("retry-after");
	if (retryAfter !== null) {
		if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
		const at = Date.parse(retryAfter);
		if (!Number.isNaN(at)) return Math.max(0, at - now);
	}
	const reset = headers.get("x-ratelimit-reset");
	if (reset !== null && /^\d+$/.test(reset)) {
		return Math.max(0, Number(reset) * 1000 - now);
	}
	return undefined;
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	if (res.body) {
		// Counted while streaming, never trusting Content-Length: a missing or
		// lying header can't make us buffer more than the cap.
		for await (const chunk of res.body) {
			total += chunk.byteLength;
			if (total > maxBytes) throw new PayloadTooLarge(maxBytes);
			chunks.push(chunk);
		}
	}
	return Buffer.concat(chunks);
}

// Origin and path only: query strings can carry tokens.
function forLogs(url: URL): string {
	return `${url.origin}${url.pathname}`;
}

export function createHttpClient(deps: HttpClientDeps = {}): HttpRequest {
	const sleep =
		deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const now = deps.now ?? Date.now;
	const random = deps.random ?? Math.random;

	async function once(
		url: URL,
		options: RequestOptions,
	): Promise<HttpResponse> {
		const headers = new Headers(options.headers);
		headers.set("user-agent", USER_AGENT);
		const res = await fetch(url, {
			method: options.method ?? "GET",
			headers,
			body: options.body,
			signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
		const body = await readCapped(res, options.maxBytes ?? DEFAULT_MAX_BYTES);
		return { status: res.status, headers: res.headers, body };
	}

	return async function request(rawUrl, options = {}) {
		const url = new URL(rawUrl);
		for (let attempt = 0; ; attempt++) {
			const last = attempt === MAX_ATTEMPTS - 1;
			const backoff = backoffMs(attempt, { ...BACKOFF, random });
			let res: HttpResponse;
			try {
				res = await once(url, options);
				countRequest(url, res.status);
			} catch (err) {
				countRequest(url, "error");
				// Network errors and timeouts are worth retrying; an oversized body isn't.
				if (err instanceof PayloadTooLarge || last) throw err;
				deps.logger?.warn(
					{
						url: forLogs(url),
						error: (err as Error).name,
						attempt: attempt + 1,
						waitMs: backoff,
					},
					"retrying request",
				);
				await sleep(backoff);
				continue;
			}
			if (!RETRY_STATUSES.has(res.status)) return res;

			const wait = serverWaitMs(res.headers, now()) ?? backoff;
			if (wait > MAX_WAIT_MS) throw new RateLimited(new Date(now() + wait));
			if (last) return res;
			deps.logger?.warn(
				{
					url: forLogs(url),
					status: res.status,
					attempt: attempt + 1,
					waitMs: wait,
				},
				"retrying request",
			);
			await sleep(wait);
		}
	};
}
