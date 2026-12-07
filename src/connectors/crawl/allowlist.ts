import { readFileSync } from "node:fs";
import { z } from "zod";

export const ALLOWLIST_PATH = "config/crawl-allowlist.json";

const Entry = z
	.object({
		url: z.url({ protocol: /^https?$/ }),
		kind: z.enum(["rss", "atom", "page"]),
	})
	.strict();

export type CrawlEntry = z.infer<typeof Entry>;

const AllowList = z.array(Entry).max(20);

// The public feeds and pages the crawler may fetch, nothing else. A missing
// file means no crawling; a malformed one is an error, never a guess.
export function loadAllowList(path = ALLOWLIST_PATH): CrawlEntry[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	return AllowList.parse(JSON.parse(text));
}
