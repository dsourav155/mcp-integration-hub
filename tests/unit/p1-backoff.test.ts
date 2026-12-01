import { describe, expect, it } from "vitest";
import { backoffMs } from "../../src/core/backoff.js";

const policy = { baseMs: 10_000, maxMs: 600_000 };

describe("p1 backoff", () => {
	it("doubles per attempt with at most ±20 % jitter", () => {
		for (const [attempt, centre] of [
			[0, 10_000],
			[1, 20_000],
			[3, 80_000],
		] as const) {
			expect(backoffMs(attempt, { ...policy, random: () => 0 })).toBe(
				centre * 0.8,
			);
			expect(backoffMs(attempt, { ...policy, random: () => 0.5 })).toBe(centre);
			expect(backoffMs(attempt, { ...policy, random: () => 0.999999 })).toBe(
				Math.round(centre * (0.8 + 0.4 * 0.999999)),
			);
		}
	});

	it("stays within bounds for real randomness", () => {
		for (let i = 0; i < 1_000; i++) {
			const ms = backoffMs(2, policy);
			expect(ms).toBeGreaterThanOrEqual(32_000);
			expect(ms).toBeLessThanOrEqual(48_000);
		}
	});

	it("never exceeds the cap, even with jitter or huge attempts", () => {
		expect(backoffMs(50, { ...policy, random: () => 0.999999 })).toBe(600_000);
		expect(backoffMs(6, { ...policy, random: () => 0.999999 })).toBe(600_000);
	});
});
