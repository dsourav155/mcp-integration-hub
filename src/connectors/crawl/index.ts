import { type ItemInput, MAX_BATCH } from "../../db/items.js";
import type { HttpResponse } from "../../http/client.js";
import { createSafeFetch, type FetchOptions } from "../../http/ssrf.js";
import type { Logger } from "../../log.js";
import type { Connector } from "../types.js";
import type { CrawlEntry } from "./allowlist.js";
import { CircuitOpen, createBreaker } from "./breaker.js";
import { extractFeed, extractPage } from "./extract.js";
import { fetchPage } from "./page.js";
import { createPoliteness } from "./polite.js";
import { createRobots } from "./robots.js";

const MIN_DELAY_MS = 1000;

type Fetch = (url: string, options?: FetchOptions) => Promise<HttpResponse>;
type Pacer = Pick<ReturnType<typeof createPoliteness>, "run">;
type Outcome = "stored" | "unchanged" | "disallowed" | "paused" | "failed";

// Crawls every allow-listed feed and page: circuit breaker per host, then
// robots.txt, then one request per second per host, then a conditional GET.
// New or changed content is extracted and stored in batches; the page's
// validators and fingerprint are saved only after its items. One broken
// host never stops the others; the sync fails only if every URL failed.
export function createCrawlConnector(deps: {
	allowList: readonly CrawlEntry[];
	fetch?: Fetch;
	polite?: Pacer;
	breaker?: ReturnType<typeof createBreaker>;
	logger?: Logger;
	now?: () => number;
}): Connector<Record<string, never>> {
	const now = deps.now ?? Date.now;
	// Only allow-listed hosts, public addresses, pinned connections.
	const fetch = deps.fetch ?? createSafeFetch({ allowList: deps.allowList });
	const polite = deps.polite ?? createPoliteness();
	const breaker = deps.breaker ?? createBreaker({ now });
	// robots.txt requests take a paced slot of their own.
	const robots = createRobots({
		fetch: (url, options) =>
			polite.run(url, MIN_DELAY_MS, () => fetch(url, options)),
		now,
	});
	// A page is requested only when robots.txt allows it, at the site's pace.
	const pageFetch = async (url: string, options?: FetchOptions) => {
		const { allowed, crawlDelayMs } = await robots.check(url);
		if (!allowed) return null;
		return polite.run(url, crawlDelayMs, () => fetch(url, options));
	};

	return {
		kind: "crawl",

		async sync(ctx, emit) {
			const crawl = async (entry: CrawlEntry): Promise<Outcome> => {
				let items: ItemInput[] = [];
				const extract = (body: Buffer) => {
					const text = body.toString("utf8");
					const at = new Date(now());
					items =
						entry.kind === "page"
							? [extractPage(text, entry.url, at)]
							: extractFeed(text, entry.url, at);
					// The fingerprint covers what is stored, not the raw bytes.
					return JSON.stringify(
						items.map((i) => [i.naturalKey, i.title, i.body, i.url]),
					);
				};
				const result = await breaker.run(entry.url, () =>
					fetchPage(
						{ repo: ctx.repo, sourceId: ctx.source.id, fetch: pageFetch },
						entry.url,
						extract,
					),
				);
				if (result.status === "disallowed") return "disallowed";
				if (result.status === "changed") {
					for (let i = 0; i < items.length; i += MAX_BATCH) {
						await emit(items.slice(i, i + MAX_BATCH), {});
					}
				}
				await result.commit();
				return result.status === "changed" ? "stored" : "unchanged";
			};

			const errors: string[] = [];
			const outcomes = await Promise.all(
				deps.allowList.map(async (entry): Promise<Outcome> => {
					const host = new URL(entry.url).host;
					try {
						const outcome = await crawl(entry);
						deps.logger?.info({ host, outcome }, "crawled");
						return outcome;
					} catch (err) {
						if (err instanceof CircuitOpen) {
							deps.logger?.info({ host }, "host paused by circuit breaker");
							return "paused";
						}
						const message = (err as Error).message;
						deps.logger?.warn({ host, error: message }, "crawl failed");
						errors.push(`${host}: ${message}`);
						return "failed";
					}
				}),
			);
			const worked = outcomes.some(
				(o) => o === "stored" || o === "unchanged" || o === "disallowed",
			);
			if (!worked && errors.length > 0) {
				throw new Error(`every allow-listed URL failed (${errors.join("; ")})`);
			}
		},
	};
}
