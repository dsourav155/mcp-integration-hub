import { readdirSync } from "node:fs";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { fixtureJson, fixtureText, useMockServer } from "../helpers/msw.js";

const FIXTURE_DIR = new URL("../fixtures/", import.meta.url);
const files = readdirSync(FIXTURE_DIR, { recursive: true, withFileTypes: true })
	.filter((d) => d.isFile())
	.map((d) =>
		`${d.parentPath.slice(FIXTURE_DIR.pathname.length)}/${d.name}`.replace(
			/^\//,
			"",
		),
	);

const ALLOWED_HOST =
	/^((.+\.)?example\.(com|org|net)|github\.com|api\.github\.com|www\.w3\.org)$/;

describe("p0 fixtures", () => {
	it("finds the expected fixture set", () => {
		expect(files).toEqual(
			expect.arrayContaining([
				"github/issues-page1.json",
				"github/issues-page2.json",
				"github/issue-single.json",
				"gcal/events-page1.json",
				"gcal/events-page2.json",
				"crawl/feed.rss.xml",
				"crawl/feed.atom.xml",
				"crawl/robots.txt",
				"crawl/page.html",
			]),
		);
	});

	it.each(files.filter((f) => f.endsWith(".json")))("%s is valid JSON", (f) => {
		expect(() => fixtureJson(f)).not.toThrow();
	});

	it.each(files.filter((f) => f.endsWith(".xml")))(
		"%s is well-formed XML and parses without entity expansion",
		(f) => {
			const xml = fixtureText(f);
			expect(XMLValidator.validate(xml)).toBe(true);
			const doc = new XMLParser({ processEntities: false }).parse(xml);
			expect(doc.rss ?? doc.feed).toBeDefined();
		},
	);

	it.each(files)("%s only uses invented people and reserved domains", (f) => {
		const text = fixtureText(f);
		for (const email of text.match(/[\w.+-]+@[\w.-]+/g) ?? []) {
			expect(email).toMatch(/@example\.(com|org|net)$/);
		}
		for (const url of text.match(/https?:\/\/[^\s"'<>]+/g) ?? []) {
			const { hostname, pathname } = new URL(url);
			expect(hostname).toMatch(ALLOWED_HOST);
			if (hostname.endsWith("github.com")) {
				expect(pathname).toMatch(/^\/(repos\/)?example-org\//);
			}
		}
	});
});

describe("p0 mock server", () => {
	const server = useMockServer();

	it("serves a fixture with provider headers", async () => {
		server.use(
			http.get(
				"https://api.github.com/repos/example-org/demo-repo/issues",
				() =>
					HttpResponse.json(fixtureJson("github/issues-page1.json"), {
						headers: {
							link: '<https://api.github.com/repos/example-org/demo-repo/issues?page=2>; rel="next"',
							etag: '"fixture-etag-1"',
						},
					}),
			),
		);
		const res = await fetch(
			"https://api.github.com/repos/example-org/demo-repo/issues",
		);
		const body = (await res.json()) as { number: number }[];
		expect(res.status).toBe(200);
		expect(res.headers.get("etag")).toBe('"fixture-etag-1"');
		expect(body.map((i) => i.number)).toEqual([1, 2]);
	});

	it("fails any request without a handler, so tests never hit the network", async () => {
		await expect(fetch("https://api.github.com/rate_limit")).rejects.toThrow();
	});
});
