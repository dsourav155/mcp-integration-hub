import { XMLParser, XMLValidator } from "fast-xml-parser";
import { htmlToText } from "../../core/text.js";
import type { ItemInput } from "../../db/items.js";

export const MAX_TEXT_CHARS = 20 * 1024;

// Text-bearing elements are kept as their raw inner XML and turned into
// plain text here: parsed as objects, mixed content like
// `<p>Hello <b>there</b></p>` would lose its word order.
const parser = new XMLParser({
	processEntities: false,
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	parseTagValue: false,
	trimValues: true,
	isArray: (name) => name === "item" || name === "entry" || name === "link",
	stopNodes: [
		"*.title",
		"*.description",
		"*.content:encoded",
		"*.content",
		"*.summary",
	],
});

type Node = Record<string, unknown>;

const XML_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

// XML's own five entities and character references, decoded once. Anything
// else (a DTD entity) stays as literal text.
function decodeXml(s: string): string {
	return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi, (m, e) => {
		const ref = (e as string).toLowerCase();
		if (ref.startsWith("#")) {
			const code = ref.startsWith("#x")
				? Number.parseInt(ref.slice(2), 16)
				: Number(ref.slice(1));
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}
		return XML_ENTITIES[ref] ?? m;
	});
}

// The text of a raw element: CDATA sections as they are, the rest
// XML-decoded, then the HTML inside stripped to plain text.
function textOf(value: unknown): string | null {
	const raw =
		typeof value === "string"
			? value
			: typeof (value as Node | undefined)?.["#text"] === "string"
				? ((value as Node)["#text"] as string)
				: null;
	if (raw === null) return null;
	const decoded = raw
		.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
		.map((part) =>
			part.startsWith("<![CDATA[") ? part.slice(9, -3) : decodeXml(part),
		)
		.join("");
	return htmlToText(decoded, MAX_TEXT_CHARS) || null;
}

function httpUrl(value: string | undefined, base: string): string | null {
	if (!value) return null;
	try {
		const url = new URL(value.trim(), base);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

function date(value: unknown): Date | null {
	const s = typeof value === "string" ? value : null;
	const t = s ? Date.parse(s) : Number.NaN;
	return Number.isNaN(t) ? null : new Date(t);
}

const plain = (value: unknown) =>
	typeof value === "string"
		? decodeXml(value).trim() || undefined
		: typeof (value as Node | undefined)?.["#text"] === "string"
			? decodeXml((value as Node)["#text"] as string).trim() || undefined
			: undefined;

function rssItem(item: Node, feedUrl: string, now: Date): ItemInput | null {
	// "link" is always parsed as a list; RSS has one.
	const link = httpUrl(
		plain((item.link as unknown[] | undefined)?.[0]),
		feedUrl,
	);
	const naturalKey = plain(item.guid) ?? link;
	if (!naturalKey) return null;
	const published = date(item.pubDate);
	return {
		naturalKey,
		kind: "post",
		title: textOf(item.title),
		body: textOf(item["content:encoded"]) ?? textOf(item.description),
		url: link,
		author: null,
		occurredAt: published,
		updatedAt: published ?? now,
	};
}

function atomLink(links: unknown, feedUrl: string): string | null {
	const list = (Array.isArray(links) ? links : [links]) as (Node | undefined)[];
	const alternate =
		list.find((l) => l?.["@_rel"] === "alternate") ??
		list.find((l) => l && l["@_rel"] === undefined);
	return httpUrl(alternate?.["@_href"] as string | undefined, feedUrl);
}

function atomEntry(entry: Node, feedUrl: string, now: Date): ItemInput | null {
	const link = atomLink(entry.link, feedUrl);
	const naturalKey = plain(entry.id) ?? link;
	if (!naturalKey) return null;
	const updated = date(plain(entry.updated));
	const published = date(plain(entry.published)) ?? updated;
	return {
		naturalKey,
		kind: "post",
		title: textOf(entry.title),
		body: textOf(entry.content) ?? textOf(entry.summary),
		url: link,
		author: null,
		occurredAt: published,
		updatedAt: updated ?? published ?? now,
	};
}

// RSS 2.0 or Atom → items. A feed that declares entities is refused outright
// (that is how XML bombs and external-entity reads are built, and real feeds
// never need them); the parser also runs with entity processing off.
export function extractFeed(
	xml: string,
	feedUrl: string,
	now: Date,
): ItemInput[] {
	if (/<!ENTITY/i.test(xml)) {
		throw new Error("refused feed: it declares XML entities");
	}
	if (XMLValidator.validate(xml) !== true) {
		throw new Error("not a valid feed: malformed XML");
	}
	let doc: Node;
	try {
		doc = parser.parse(xml) as Node;
	} catch {
		throw new Error("not a valid feed: unreadable XML");
	}
	const channel = (doc.rss as Node | undefined)?.channel as Node | undefined;
	const feed = doc.feed as Node | undefined;
	const entries: (ItemInput | null)[] = channel
		? ((channel.item as Node[] | undefined) ?? []).map((i) =>
				rssItem(i, feedUrl, now),
			)
		: feed
			? ((feed.entry as Node[] | undefined) ?? []).map((e) =>
					atomEntry(e, feedUrl, now),
				)
			: (() => {
					throw new Error("not a valid feed: no RSS channel or Atom feed");
				})();
	return entries.filter((e): e is ItemInput => e !== null);
}

// An HTML page → one item: its <title> and visible text.
export function extractPage(html: string, url: string, now: Date): ItemInput {
	const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
	const visible = html
		.replace(/<head\b[\s\S]*?(?:<\/head\s*>|$)/gi, "")
		.replace(
			/<(noscript|template|svg|iframe|object)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
			"",
		)
		// Line breaks in HTML source are only whitespace; block ends make lines.
		.replace(/\s+/g, " ");
	return {
		naturalKey: url,
		kind: "page",
		title: title ? htmlToText(title, 500) || null : null,
		body: htmlToText(visible, MAX_TEXT_CHARS) || null,
		url,
		author: null,
		occurredAt: null,
		updatedAt: now,
	};
}
