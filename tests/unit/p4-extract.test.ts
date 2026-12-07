import { describe, expect, it } from "vitest";
import {
	extractFeed,
	extractPage,
	MAX_TEXT_CHARS,
} from "../../src/connectors/crawl/extract.js";
import { fixtureText } from "../helpers/msw.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const RSS_URL = "https://blog.example.org/feed.xml";

const rss = (items: string, head = "") =>
	`<?xml version="1.0"?>${head}<rss version="2.0"><channel><title>T</title>${items}</channel></rss>`;

describe("p4 RSS, Atom and HTML extraction", () => {
	it("maps an RSS feed to items", () => {
		const items = extractFeed(fixtureText("crawl/feed.rss.xml"), RSS_URL, NOW);
		expect(items).toEqual([
			{
				naturalKey: "example-post-001",
				kind: "post",
				title: "Idempotent upserts in practice",
				body: "Why ON CONFLICT beats read-then-write.",
				url: "https://blog.example.org/posts/idempotent-upserts",
				author: null,
				occurredAt: new Date("2026-10-06T08:00:00Z"),
				updatedAt: new Date("2026-10-06T08:00:00Z"),
			},
			{
				naturalKey: "https://blog.example.org/posts/durable-queues",
				kind: "post",
				title: "Queues that survive restarts",
				body: "Jobs live in Postgres, so a crash loses nothing.",
				url: "https://blog.example.org/posts/durable-queues",
				author: null,
				occurredAt: new Date("2026-10-07T08:00:00Z"),
				updatedAt: new Date("2026-10-07T08:00:00Z"),
			},
		]);
	});

	it("maps an Atom feed to items", () => {
		const items = extractFeed(
			fixtureText("crawl/feed.atom.xml"),
			"https://changelog.example.net/feed.atom",
			NOW,
		);
		expect(items).toEqual([
			{
				naturalKey: "urn:example:changelog:v2-3",
				kind: "post",
				title: "v2.3 released",
				body: "Faster sync and a new health endpoint.",
				url: "https://changelog.example.net/v2-3",
				author: null,
				occurredAt: new Date("2026-10-08T09:00:00Z"),
				updatedAt: new Date("2026-10-08T09:00:00Z"),
			},
			{
				naturalKey: "urn:example:changelog:v2-2",
				kind: "post",
				title: "v2.2 released",
				body: "Bug fixes.",
				url: "https://changelog.example.net/v2-2",
				author: null,
				occurredAt: new Date("2026-09-20T09:00:00Z"),
				updatedAt: new Date("2026-09-20T09:00:00Z"),
			},
		]);
	});

	it("picks the alternate link among several Atom links, and reads xhtml content", () => {
		const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
			<entry><id>e1</id><title type="html">A &amp;amp; B</title>
				<link rel="self" href="https://changelog.example.net/e1.atom"/>
				<link rel="alternate" href="/e1"/>
				<published>2026-10-01T00:00:00Z</published><updated>2026-10-02T00:00:00Z</updated>
				<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Hello <b>there</b></p></div></content>
			</entry></feed>`;
		const [item] = extractFeed(atom, "https://changelog.example.net/feed", NOW);
		expect(item).toMatchObject({
			naturalKey: "e1",
			title: "A & B",
			url: "https://changelog.example.net/e1",
			body: "Hello there",
			occurredAt: new Date("2026-10-01T00:00:00Z"),
			updatedAt: new Date("2026-10-02T00:00:00Z"),
		});
	});

	it("turns an HTML page into one item: title and visible text only", () => {
		const item = extractPage(
			fixtureText("crawl/page.html"),
			"https://status.example.com/",
			NOW,
		);
		expect(item).toEqual({
			naturalKey: "https://status.example.com/",
			kind: "page",
			title: "Example Status Page",
			body: "All systems operational\nLast incident: queue backlog, resolved.",
			url: "https://status.example.com/",
			author: null,
			occurredAt: null,
			updatedAt: NOW,
		});
		expect(item.body).not.toContain("tracking");
		expect(item.body).not.toContain("sans-serif");
	});

	it("never lets script text into a body, even escaped inside a feed", () => {
		const [item] = extractFeed(
			rss(
				"<item><guid>s1</guid><description>&lt;script&gt;steal()&lt;/script&gt;&lt;p&gt;safe&lt;/p&gt;</description></item>",
			),
			RSS_URL,
			NOW,
		);
		expect(item?.body).toBe("safe");
		const page = extractPage(
			"<html><body><noscript>no js</noscript><template>tpl</template><svg><text>svg</text></svg>visible<script>steal()</script></body></html>",
			"https://status.example.com/",
			NOW,
		);
		expect(page.body).toBe("visible");
	});

	it("refuses a billion-laughs bomb quickly, without expanding it", () => {
		const bomb = rss(
			"<item><guid>b1</guid><title>&lol9;</title><description>&lol9;</description></item>",
			`<!DOCTYPE rss [
				<!ENTITY lol "lol">
				<!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
				<!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">
				<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
				<!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
				<!ENTITY lol5 "&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;">
				<!ENTITY lol6 "&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;">
				<!ENTITY lol7 "&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;">
				<!ENTITY lol8 "&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;">
				<!ENTITY lol9 "&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;">
			]>`,
		);
		const started = performance.now();
		expect(() => extractFeed(bomb, RSS_URL, NOW)).toThrow(/entit/);
		expect(performance.now() - started).toBeLessThan(500);
	});

	it("refuses external entities (XXE) without resolving them", () => {
		const xxe = rss(
			"<item><guid>x1</guid><title>t</title><description>&xxe;</description></item>",
			'<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
		);
		const err = (() => {
			try {
				extractFeed(xxe, RSS_URL, NOW);
			} catch (e) {
				return e as Error;
			}
		})();
		expect(err?.message).toMatch(/entit/);
		expect(err?.message).not.toMatch(/root:|passwd/);
	});

	it(`caps bodies at ${MAX_TEXT_CHARS} characters`, () => {
		expect(MAX_TEXT_CHARS).toBe(20 * 1024);
		const [item] = extractFeed(
			rss(
				`<item><guid>c1</guid><description>${"y".repeat(50_000)}</description></item>`,
			),
			RSS_URL,
			NOW,
		);
		expect(item?.body).toHaveLength(MAX_TEXT_CHARS);
		const page = extractPage(
			`<html><title>t</title><body>${"z ".repeat(30_000)}</body></html>`,
			"https://status.example.com/",
			NOW,
		);
		expect(page.body?.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
	});

	it("keeps only http(s) links and resolves relative ones against the feed", () => {
		const items = extractFeed(
			rss(
				"<item><guid>l1</guid><link>javascript:alert(1)</link></item>" +
					"<item><guid>l2</guid><link>/posts/two</link></item>",
			),
			RSS_URL,
			NOW,
		);
		expect(items.map((i) => i.url)).toEqual([
			null,
			"https://blog.example.org/posts/two",
		]);
	});

	it("skips entries without an id or link, and uses the fetch time when there's no date", () => {
		const items = extractFeed(
			rss(
				"<item><title>no key</title></item><item><guid>d1</guid><pubDate>not a date</pubDate></item>",
			),
			RSS_URL,
			NOW,
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			naturalKey: "d1",
			occurredAt: null,
			updatedAt: NOW,
		});
	});

	it("prefers full content over the summary, and reads CDATA", () => {
		const [item] = extractFeed(
			rss(
				'<item><guid>c1</guid><description>short</description><content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p>The <em>full</em> post</p>]]></content:encoded></item>',
			),
			RSS_URL,
			NOW,
		);
		expect(item?.body).toBe("The full post");
	});

	it("decodes XML entities exactly once in ids and links", () => {
		const [item] = extractFeed(
			rss(
				"<item><guid>a&amp;amp;b</guid><link>https://blog.example.org/p?x=1&amp;y=2</link></item>",
			),
			RSS_URL,
			NOW,
		);
		expect(item?.naturalKey).toBe("a&amp;b");
		expect(item?.url).toBe("https://blog.example.org/p?x=1&y=2");
	});

	it("refuses malformed XML or a document that isn't a feed", () => {
		expect(() => extractFeed("<rss><channel>", RSS_URL, NOW)).toThrow(/feed/);
		expect(() =>
			extractFeed("<?xml version='1.0'?><html/>", RSS_URL, NOW),
		).toThrow(/feed/);
	});
});
