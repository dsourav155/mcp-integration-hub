import { describe, expect, it } from "vitest";
import { createRobots } from "../../src/connectors/crawl/robots.js";
import type { HttpResponse } from "../../src/http/client.js";
import { fixtureText } from "../helpers/msw.js";

const DAY = 24 * 3600_000;
const ROBOTS = fixtureText("crawl/robots.txt");

type Reply = { status: number; body?: string } | Error;

// A fake fetch: robots.txt answers come from `robots` in order (the last one
// repeats), every other URL gets a 200. Records every URL requested.
function site(...robots: Reply[]) {
	const requested: string[] = [];
	let robotsCalls = 0;
	const fetch = async (url: string): Promise<HttpResponse> => {
		requested.push(url);
		let reply: Reply = { status: 200, body: "page" };
		if (new URL(url).pathname === "/robots.txt") {
			reply = robots[Math.min(robotsCalls++, robots.length - 1)] ?? reply;
		}
		if (reply instanceof Error) throw reply;
		return {
			status: reply.status,
			headers: new Headers(),
			body: Buffer.from(reply.body ?? ""),
		};
	};
	return { fetch, requested };
}

function clock(start = Date.parse("2026-12-07T00:00:00Z")) {
	let t = start;
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

describe("p4 robots.txt", () => {
	it("never requests a disallowed path, and reads Crawl-delay", async () => {
		const { fetch, requested } = site({ status: 200, body: ROBOTS });
		const robots = createRobots({ fetch });

		expect(
			await robots.fetchIfAllowed("https://feeds.example.com/private/x"),
		).toBeNull();
		const page = await robots.fetchIfAllowed(
			"https://feeds.example.com/news.xml",
		);
		expect(page?.status).toBe(200);
		expect(requested).toEqual([
			"https://feeds.example.com/robots.txt",
			"https://feeds.example.com/news.xml",
		]);
		expect(await robots.check("https://feeds.example.com/news.xml")).toEqual({
			allowed: true,
			crawlDelayMs: 2000,
		});
	});

	it("follows a group written for our User-Agent over the * group", async () => {
		const { fetch } = site({
			status: 200,
			body: "User-agent: *\nAllow: /\n\nUser-agent: mcp-integration-hub\nDisallow: /feeds/\n",
		});
		const robots = createRobots({ fetch });
		expect(
			(await robots.check("https://feeds.example.com/feeds/a")).allowed,
		).toBe(false);
		expect(
			(await robots.check("https://feeds.example.com/other")).allowed,
		).toBe(true);
	});

	it("isn't bound by groups for other bots", async () => {
		const { fetch } = site({
			status: 200,
			body: "User-agent: BadBot\nDisallow: /\n",
		});
		const robots = createRobots({ fetch });
		expect((await robots.check("https://feeds.example.com/a")).allowed).toBe(
			true,
		);
	});

	it("caches robots.txt per origin for 24 hours", async () => {
		const { fetch, requested } = site({ status: 200, body: ROBOTS });
		const time = clock();
		const robots = createRobots({ fetch, now: time.now });
		const robotsFetches = () =>
			requested.filter((u) => u.endsWith("/robots.txt"));

		await robots.check("https://feeds.example.com/a");
		await robots.check("https://feeds.example.com/b");
		time.advance(DAY - 1);
		await robots.check("https://feeds.example.com/c");
		expect(robotsFetches()).toEqual(["https://feeds.example.com/robots.txt"]);

		await robots.check("http://feeds.example.com/a");
		await robots.check("https://blog.example.org/a");
		expect(robotsFetches()).toHaveLength(3);

		time.advance(2);
		await robots.check("https://feeds.example.com/d");
		expect(robotsFetches()).toHaveLength(4);
	});

	it("shares one robots.txt request between concurrent checks", async () => {
		const { fetch, requested } = site({ status: 200, body: ROBOTS });
		const robots = createRobots({ fetch });
		await Promise.all([
			robots.check("https://feeds.example.com/a"),
			robots.check("https://feeds.example.com/b"),
			robots.check("https://feeds.example.com/c"),
		]);
		expect(requested).toEqual(["https://feeds.example.com/robots.txt"]);
	});

	it("treats a missing robots.txt (404) as allow-all, with the minimum delay", async () => {
		const { fetch } = site({ status: 404 });
		const robots = createRobots({ fetch });
		expect(await robots.check("https://feeds.example.com/private/x")).toEqual({
			allowed: true,
			crawlDelayMs: 1000,
		});
	});

	it("treats an unreachable robots.txt (5xx) as disallow-all, for this run only", async () => {
		const { fetch, requested } = site(
			{ status: 503 },
			{ status: 200, body: ROBOTS },
		);
		const robots = createRobots({ fetch });
		expect(
			await robots.fetchIfAllowed("https://feeds.example.com/news.xml"),
		).toBeNull();
		expect(requested).toEqual(["https://feeds.example.com/robots.txt"]);

		// Not cached: the next run asks again and gets the real rules.
		expect(
			(await robots.check("https://feeds.example.com/news.xml")).allowed,
		).toBe(true);
	});

	it("treats a network error or a refused redirect as disallow-all", async () => {
		const { fetch } = site(new Error("ECONNRESET"));
		const robots = createRobots({ fetch });
		expect((await robots.check("https://feeds.example.com/a")).allowed).toBe(
			false,
		);
	});

	it("never goes faster than one request per second", async () => {
		const { fetch } = site({
			status: 200,
			body: "User-agent: *\nCrawl-delay: 0.2\n",
		});
		const robots = createRobots({ fetch });
		expect(
			(await robots.check("https://feeds.example.com/a")).crawlDelayMs,
		).toBe(1000);
	});
});
