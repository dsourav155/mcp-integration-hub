import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPoliteness } from "../../src/connectors/crawl/polite.js";

const T0 = Date.parse("2026-12-07T00:00:00Z");

describe("p4 per-host politeness", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// Runs `count` tasks for a URL and records when each started and how many
	// were running at once on that host.
	function load(
		polite: ReturnType<typeof createPoliteness>,
		url: string,
		count: number,
		delayMs = 1000,
		taskMs = 0,
	) {
		const starts: number[] = [];
		let running = 0;
		let maxRunning = 0;
		const done = Promise.all(
			Array.from({ length: count }, (_, i) =>
				polite.run(`${url}/${i}`, delayMs, async () => {
					starts.push(Date.now() - T0);
					running++;
					maxRunning = Math.max(maxRunning, running);
					await new Promise((r) => setTimeout(r, taskMs));
					running--;
					return i;
				}),
			),
		);
		return { starts, done, maxRunning: () => maxRunning };
	}

	it("spaces 5 requests to one host at least 1 s apart: 4 s in total", async () => {
		const polite = createPoliteness();
		const a = load(polite, "https://feeds.example.com", 5);
		await vi.runAllTimersAsync();
		expect(await a.done).toEqual([0, 1, 2, 3, 4]);
		expect(a.starts).toEqual([0, 1000, 2000, 3000, 4000]);
		expect(a.maxRunning()).toBe(1);
	});

	it("runs two hosts in parallel", async () => {
		const polite = createPoliteness();
		const a = load(polite, "https://feeds.example.com", 3);
		const b = load(polite, "https://blog.example.org", 3);
		await vi.runAllTimersAsync();
		await Promise.all([a.done, b.done]);
		expect(a.starts).toEqual([0, 1000, 2000]);
		expect(b.starts).toEqual([0, 1000, 2000]);
		expect(Date.now() - T0).toBe(2000);
	});

	it("respects a longer Crawl-delay and never goes below 1 s", async () => {
		const polite = createPoliteness();
		const slow = load(polite, "https://slow.example.com", 3, 2500);
		const eager = load(polite, "https://eager.example.com", 3, 100);
		await vi.runAllTimersAsync();
		await Promise.all([slow.done, eager.done]);
		expect(slow.starts).toEqual([0, 2500, 5000]);
		expect(eager.starts).toEqual([0, 1000, 2000]);
	});

	it("never overlaps requests to a host, even when one is slower than the delay", async () => {
		const polite = createPoliteness();
		const a = load(polite, "https://feeds.example.com", 3, 1000, 1500);
		await vi.runAllTimersAsync();
		await a.done;
		expect(a.maxRunning()).toBe(1);
		expect(a.starts).toEqual([0, 1500, 3000]);
	});

	it("treats ports and letter case of one host as the same host", async () => {
		const polite = createPoliteness();
		const starts: number[] = [];
		const task = async () => {
			starts.push(Date.now() - T0);
		};
		const all = Promise.all([
			polite.run("https://Feeds.Example.com/a", 1000, task),
			polite.run("http://feeds.example.com/b", 1000, task),
		]);
		await vi.runAllTimersAsync();
		await all;
		expect(starts).toEqual([0, 1000]);
	});

	it("keeps the pace after a failed request and passes the error on", async () => {
		const polite = createPoliteness();
		const starts: number[] = [];
		const failing = polite.run(
			"https://feeds.example.com/a",
			1000,
			async () => {
				starts.push(Date.now() - T0);
				throw new Error("boom");
			},
		);
		const next = polite.run("https://feeds.example.com/b", 1000, async () => {
			starts.push(Date.now() - T0);
			return "ok";
		});
		const outcome = failing.catch((e: Error) => e.message);
		await vi.runAllTimersAsync();
		expect(await outcome).toBe("boom");
		expect(await next).toBe("ok");
		expect(starts).toEqual([0, 1000]);
	});

	it("keeps the full gap even when a timer fires early", async () => {
		// Real timers can wake about 1 ms before the requested time.
		const early = async (ms: number) => {
			vi.setSystemTime(Date.now() + Math.max(1, ms - 1));
		};
		const polite = createPoliteness({ sleep: early });
		const starts: number[] = [];
		const task = async () => {
			starts.push(Date.now() - T0);
		};
		await Promise.all([
			polite.run("https://feeds.example.com/a", 1000, task),
			polite.run("https://feeds.example.com/b", 1000, task),
			polite.run("https://feeds.example.com/c", 1000, task),
		]);
		expect(starts).toEqual([0, 1000, 2000]);
	});

	it("doesn't wait before the first request to a host, or after a long pause", async () => {
		const polite = createPoliteness();
		const starts: number[] = [];
		const task = async () => {
			starts.push(Date.now() - T0);
		};
		await polite.run("https://feeds.example.com/a", 1000, task);
		await vi.advanceTimersByTimeAsync(5000);
		const later = polite.run("https://feeds.example.com/b", 1000, task);
		await vi.runAllTimersAsync();
		await later;
		expect(starts).toEqual([0, 5000]);
	});
});
