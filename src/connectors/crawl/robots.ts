import robotsParserModule from "robots-parser";
import { type HttpResponse, USER_AGENT } from "../../http/client.js";
import type { FetchOptions } from "../../http/ssrf.js";

// The package is CommonJS (`module.exports = fn`) but its types declare an
// ES default export, so under NodeNext the import is typed as the module.
const robotsParser =
	robotsParserModule as unknown as typeof robotsParserModule.default;

const CACHE_MS = 24 * 3600_000;
const MIN_DELAY_MS = 1000;
const MAX_ROBOTS_BYTES = 512 * 1024;

export type Fetch = (
	url: string,
	options?: FetchOptions,
) => Promise<HttpResponse>;

interface Rules {
	allows(url: string): boolean;
	delaySeconds: number | undefined;
	// Unreachable rules aren't cached: the next run asks again.
	cacheable: boolean;
}

const ALLOW_ALL: Rules = {
	allows: () => true,
	delaySeconds: undefined,
	cacheable: true,
};
const DISALLOW_ALL: Rules = {
	allows: () => false,
	delaySeconds: undefined,
	cacheable: false,
};

export function createRobots(deps: { fetch: Fetch; now?: () => number }) {
	const now = deps.now ?? Date.now;
	const cache = new Map<string, { rules: Rules; until: number }>();

	async function load(origin: string): Promise<Rules> {
		const robotsUrl = `${origin}/robots.txt`;
		let res: HttpResponse;
		try {
			res = await deps.fetch(robotsUrl, { maxBytes: MAX_ROBOTS_BYTES });
		} catch {
			return DISALLOW_ALL;
		}
		// No robots.txt means no rules; a server error means we can't know them.
		if (res.status >= 400 && res.status < 500) return ALLOW_ALL;
		if (res.status !== 200) return DISALLOW_ALL;
		const robots = robotsParser(robotsUrl, res.body.toString("utf8"));
		return {
			allows: (url) => robots.isAllowed(url, USER_AGENT) === true,
			delaySeconds: robots.getCrawlDelay(USER_AGENT),
			cacheable: true,
		};
	}

	// Concurrent checks for one origin share a single robots.txt request.
	const inFlight = new Map<string, Promise<Rules>>();

	async function rulesFor(origin: string): Promise<Rules> {
		const hit = cache.get(origin);
		if (hit && now() <= hit.until) return hit.rules;
		let pending = inFlight.get(origin);
		if (!pending) {
			pending = load(origin).finally(() => inFlight.delete(origin));
			inFlight.set(origin, pending);
		}
		const rules = await pending;
		if (rules.cacheable) cache.set(origin, { rules, until: now() + CACHE_MS });
		else cache.delete(origin);
		return rules;
	}

	async function check(
		url: string,
	): Promise<{ allowed: boolean; crawlDelayMs: number }> {
		const rules = await rulesFor(new URL(url).origin);
		return {
			allowed: rules.allows(url),
			crawlDelayMs: Math.max(MIN_DELAY_MS, (rules.delaySeconds ?? 0) * 1000),
		};
	}

	return {
		check,
		// The only way the crawler fetches a page: a disallowed URL is never requested.
		async fetchIfAllowed(
			url: string,
			options?: FetchOptions,
		): Promise<HttpResponse | null> {
			if (!(await check(url)).allowed) return null;
			return deps.fetch(url, options);
		},
	};
}
