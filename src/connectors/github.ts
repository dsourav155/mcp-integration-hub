import { z } from "zod";
import type { ItemInput } from "../db/items.js";
import {
	type HttpRequest,
	type HttpResponse,
	RateLimited,
} from "../http/client.js";
import type { Logger } from "../log.js";
import { PermanentError } from "../queue/jobs.js";
import type { Connector } from "./types.js";

const API = "https://api.github.com";
const MAX_BODY_CHARS = 64 * 1024;
// The next `since` starts 5 minutes before the newest update seen. GitHub's
// issue list can lag behind writes by seconds, so an issue updated just
// before a newer one may only show up on a later sync; the overlap keeps it
// in range. Re-fetching is cheap: the upsert ignores unchanged items, and an
// unchanged query still gets a free 304.
const OVERLAP_MS = 5 * 60_000;

// Below this many calls left, stop and resume at the reset instead of
// spending the last of the hourly budget.
const MIN_REMAINING = 50;

export const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}$/;
// owner/name; a name of "." or ".." would change the request path.
export const GITHUB_REPO =
	/^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export interface GithubCursor {
	repos: Record<string, { since?: string; etag?: string }>;
}

const Settings = z.object({
	account: z.string(),
	repos: z.array(z.string().regex(GITHUB_REPO)).min(1).max(10),
});

const timestamp = z.iso.datetime({ offset: true });

// Required fields are enforced and unknown fields ignored. A record that
// doesn't match is skipped and counted instead of failing the whole sync.
const Issue = z.object({
	number: z.number().int().positive(),
	title: z.string(),
	body: z.string().nullish(),
	html_url: z.url({ protocol: /^https$/ }),
	user: z.object({ login: z.string() }).nullish(),
	state: z.string(),
	labels: z
		.array(z.union([z.string(), z.object({ name: z.string() })]))
		.default([]),
	created_at: timestamp,
	updated_at: timestamp,
	closed_at: timestamp.nullish(),
	pull_request: z.object({}).loose().optional(),
});

type Issue = z.infer<typeof Issue>;

function toItem(repo: string, issue: Issue): ItemInput {
	return {
		naturalKey: `${repo}#${issue.number}`,
		kind: issue.pull_request ? "pull_request" : "issue",
		title: issue.title,
		body: issue.body?.slice(0, MAX_BODY_CHARS) ?? null,
		url: issue.html_url,
		author: issue.user?.login ?? null,
		occurredAt: new Date(issue.created_at),
		updatedAt: new Date(issue.updated_at),
		// Only what the body and title don't already say; nothing personal.
		raw: {
			state: issue.state,
			labels: issue.labels.map((l) => (typeof l === "string" ? l : l.name)),
			closed_at: issue.closed_at ?? null,
		},
	};
}

// Follows only rel="next" links back to the API itself: the request carries
// the token, so a link to any other host is an error, never a fetch.
function nextLink(header: string | null): URL | null {
	const match = header?.match(/<([^>]+)>;\s*rel="next"/);
	if (!match?.[1]) return null;
	const next = new URL(match[1]);
	if (next.origin !== API) throw new Error("unexpected pagination link");
	return next;
}

function resetTime(res: HttpResponse, now: number): Date {
	const reset = res.headers.get("x-ratelimit-reset");
	return reset && /^\d+$/.test(reset)
		? new Date(Number(reset) * 1000)
		: new Date(now + 60_000);
}

// A 403/429 is a rate limit when GitHub says when to come back: Retry-After
// (secondary limit) or zero calls remaining (primary limit).
function rateLimitedUntil(res: HttpResponse, now: number): Date | null {
	const retryAfter = res.headers.get("retry-after");
	if (retryAfter && /^\d+$/.test(retryAfter)) {
		return new Date(now + Number(retryAfter) * 1000);
	}
	if (res.headers.get("x-ratelimit-remaining") === "0")
		return resetTime(res, now);
	return null;
}

function checkStatus(res: HttpResponse, repo: string, now: number): void {
	if (res.status === 200) return;
	if (res.status === 401) {
		throw new PermanentError(
			"GitHub rejected the token (401); reconnect the source",
		);
	}
	if (res.status === 403 || res.status === 429) {
		const until = rateLimitedUntil(res, now);
		if (until) throw new RateLimited(until);
		if (res.status === 403) {
			throw new PermanentError(
				`the token cannot read ${repo} (403); check its repository access`,
			);
		}
	}
	if (res.status === 404) {
		throw new PermanentError(
			`repository ${repo} not found or not visible to the token (404)`,
			"failing",
		);
	}
	throw new Error(`GitHub ${repo}: HTTP ${res.status}`);
}

export function createGithubConnector(deps: {
	request: HttpRequest;
	logger?: Logger;
	now?: () => number;
}): Connector<GithubCursor> {
	const now = deps.now ?? Date.now;
	return {
		kind: "github",

		async sync(ctx, emit) {
			const settings = Settings.safeParse(ctx.source.settings);
			if (!settings.success) {
				throw new PermanentError("source settings are invalid", "failing");
			}
			const token = await ctx.creds();
			const headers = {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${token}`,
				"x-github-api-version": "2022-11-28",
			};
			const cursor: GithubCursor = structuredClone(ctx.cursor ?? { repos: {} });
			// Calls left this hour, from the last response; checked before every request.
			let budget: { remaining: number; reset: Date } | undefined;

			// A webhook names one repository; the schedule syncs them all.
			const target = ctx.target?.toLowerCase();
			const repos = target
				? settings.data.repos.filter((r) => r.toLowerCase() === target)
				: settings.data.repos;
			for (const repo of repos) {
				const previous = cursor.repos[repo] ?? {};
				let url: URL | null = new URL(`${API}/repos/${repo}/issues`);
				url.search = new URLSearchParams({
					state: "all",
					per_page: "100",
					sort: "updated",
					direction: "asc",
					...(previous.since ? { since: previous.since } : {}),
				}).toString();
				let since = previous.since;
				let etag: string | undefined;
				let first = true;

				while (url) {
					if (ctx.signal.aborted) throw new Error("sync aborted");
					if (budget && budget.remaining < MIN_REMAINING) {
						throw new RateLimited(budget.reset);
					}
					const res = await deps.request(url.href, {
						headers:
							first && previous.etag
								? { ...headers, "if-none-match": previous.etag }
								: headers,
					});
					// Nothing changed since the last full pass; doesn't count against the rate limit.
					const remaining = res.headers.get("x-ratelimit-remaining");
					if (remaining !== null && /^\d+$/.test(remaining)) {
						budget = {
							remaining: Number(remaining),
							reset: resetTime(res, now()),
						};
					}
					if (first && res.status === 304) break;
					checkStatus(res, repo, now());
					if (first) etag = res.headers.get("etag") ?? undefined;

					const records: unknown = JSON.parse(res.body.toString("utf8"));
					if (!Array.isArray(records)) {
						throw new Error(`GitHub ${repo}: expected a list of issues`);
					}
					const items: ItemInput[] = [];
					for (const record of records) {
						const parsed = Issue.safeParse(record);
						if (parsed.success) items.push(toItem(repo, parsed.data));
					}
					const skipped = records.length - items.length;
					if (skipped > 0)
						deps.logger?.warn({ repo, skipped }, "skipped malformed issues");

					const newest = Math.max(...items.map((i) => i.updatedAt.getTime()));
					if (Number.isFinite(newest)) {
						since = new Date(newest - OVERLAP_MS).toISOString();
					}
					url = nextLink(res.headers.get("link"));
					// The ETag describes the whole first page, so it's kept only
					// once every page of this pass is stored.
					cursor.repos[repo] = url ? { since } : { since, etag };
					await emit(items, structuredClone(cursor));
					first = false;
				}
			}
		},
	};
}
