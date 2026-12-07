import { describe, expect, it } from "vitest";
import {
	CircuitOpen,
	createBreaker,
} from "../../src/connectors/crawl/breaker.js";

const MIN = 60_000;
const A = "https://feeds.example.com/news.xml";
const B = "https://blog.example.org/feed";

function setup() {
	let t = Date.parse("2026-12-07T00:00:00Z");
	const breaker = createBreaker({ now: () => t });
	let calls = 0;
	const ok = async () => {
		calls++;
		return "ok";
	};
	const boom = async () => {
		calls++;
		throw new Error("HTTP 503");
	};
	const attempt = (url: string, task: () => Promise<string>) =>
		breaker.run(url, task).catch((e: Error) => e);
	return {
		breaker,
		ok,
		boom,
		attempt,
		calls: () => calls,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

describe("p4 per-host circuit breaker", () => {
	it("opens after 3 consecutive failures and then refuses without calling the host", async () => {
		const s = setup();
		for (let i = 0; i < 3; i++) {
			expect(await s.attempt(A, s.boom)).toBeInstanceOf(Error);
		}
		expect(s.calls()).toBe(3);
		const refused = await s.attempt(A, s.ok);
		expect(refused).toBeInstanceOf(CircuitOpen);
		expect((refused as Error).message).toContain("feeds.example.com");
		expect(s.calls()).toBe(3);
	});

	it("passes the task's own error through while closed", async () => {
		const s = setup();
		const err = await s.attempt(A, s.boom);
		expect(err).not.toBeInstanceOf(CircuitOpen);
		expect((err as Error).message).toBe("HTTP 503");
	});

	it("a success resets the count", async () => {
		const s = setup();
		await s.attempt(A, s.boom);
		await s.attempt(A, s.boom);
		expect(await s.attempt(A, s.ok)).toBe("ok");
		await s.attempt(A, s.boom);
		await s.attempt(A, s.boom);
		expect(await s.attempt(A, s.ok)).toBe("ok");
	});

	it("stays open for 30 minutes, then lets one probe through (half-open)", async () => {
		const s = setup();
		for (let i = 0; i < 3; i++) await s.attempt(A, s.boom);
		s.advance(30 * MIN - 1);
		expect(await s.attempt(A, s.ok)).toBeInstanceOf(CircuitOpen);

		s.advance(1);
		// While the probe is in flight, other requests to the host are refused.
		let release: (v: string) => void = () => {};
		const probe = s.breaker.run(
			A,
			() =>
				new Promise<string>((r) => {
					release = r;
				}),
		);
		expect(await s.attempt(A, s.ok)).toBeInstanceOf(CircuitOpen);
		release("probed");
		expect(await probe).toBe("probed");

		// The probe worked: closed again.
		expect(await s.attempt(A, s.ok)).toBe("ok");
	});

	it("a failed probe opens the circuit for another 30 minutes", async () => {
		const s = setup();
		for (let i = 0; i < 3; i++) await s.attempt(A, s.boom);
		s.advance(30 * MIN);
		expect(await s.attempt(A, s.boom)).not.toBeInstanceOf(CircuitOpen);
		const calls = s.calls();
		s.advance(30 * MIN - 1);
		expect(await s.attempt(A, s.ok)).toBeInstanceOf(CircuitOpen);
		expect(s.calls()).toBe(calls);
		s.advance(1);
		expect(await s.attempt(A, s.ok)).toBe("ok");
	});

	it("a broken host never blocks another", async () => {
		const s = setup();
		for (let i = 0; i < 3; i++) await s.attempt(A, s.boom);
		expect(await s.attempt(A, s.ok)).toBeInstanceOf(CircuitOpen);
		expect(await s.attempt(B, s.ok)).toBe("ok");
		// Another page on the broken host shares its circuit.
		expect(
			await s.attempt("https://feeds.example.com/other.xml", s.ok),
		).toBeInstanceOf(CircuitOpen);
	});
});
