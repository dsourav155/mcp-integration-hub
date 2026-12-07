import { sha256 } from "../../core/hash.js";
import type { CrawlPageState, WorkspaceRepo } from "../../db/repo.js";
import type { HttpResponse } from "../../http/client.js";
import type { FetchOptions } from "../../http/ssrf.js";

export const PAGE_LIMITS = { maxBytes: 2 * 1024 * 1024, timeoutMs: 15_000 };

// Fetches through robots.txt: null means the page is disallowed.
export type PageFetch = (
	url: string,
	options?: FetchOptions,
) => Promise<HttpResponse | null>;

export type PageResult =
	| { status: "disallowed" }
	| { status: "unchanged"; commit: () => Promise<void> }
	| {
			status: "changed";
			text: string;
			commit: () => Promise<void>;
	  };

// Asks the site whether the page changed since the last fetch (ETag and
// Last-Modified), and if it sent the page anyway, compares a hash of the
// extracted text: a new ETag over the same words is not a change.
//
// The new state is saved only when the caller runs `commit`, after storing
// what it extracted. A crash in between means one extra fetch, never a
// change that is recorded as seen but was never stored.
export async function fetchPage(
	deps: { repo: WorkspaceRepo; sourceId: string; fetch: PageFetch },
	url: string,
	extract: (body: Buffer) => string,
): Promise<PageResult> {
	const previous = await deps.repo.getCrawlPage(deps.sourceId, url);
	const headers: Record<string, string> = {};
	if (previous?.etag) headers["if-none-match"] = previous.etag;
	if (previous?.lastModified)
		headers["if-modified-since"] = previous.lastModified;

	const res = await deps.fetch(url, { ...PAGE_LIMITS, headers });
	if (!res) return { status: "disallowed" };

	const save = (state: CrawlPageState) => () =>
		deps.repo.saveCrawlPage(deps.sourceId, url, state);

	if (res.status === 304 && previous) {
		return {
			status: "unchanged",
			commit: save({
				etag: res.headers.get("etag") ?? previous.etag,
				lastModified: res.headers.get("last-modified") ?? previous.lastModified,
				contentHash: previous.contentHash,
			}),
		};
	}
	if (res.status !== 200) {
		// Origin and path only: a query string could carry a key.
		const { origin, pathname } = new URL(url);
		throw new Error(`${origin}${pathname}: HTTP ${res.status}`);
	}

	const text = extract(res.body);
	const contentHash = sha256(text);
	const commit = save({
		etag: res.headers.get("etag"),
		lastModified: res.headers.get("last-modified"),
		contentHash,
	});
	if (previous?.contentHash?.equals(contentHash)) {
		return { status: "unchanged", commit };
	}
	return { status: "changed", text, commit };
}
