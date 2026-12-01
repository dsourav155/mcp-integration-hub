import { describe, expect, it } from "vitest";
import { canonicalJson, sha256 } from "../../src/core/hash.js";

describe("p1 canonical JSON and hashing", () => {
	it("ignores key order, at every depth", () => {
		expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(
			canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }),
		);
		expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
	});

	it("keeps array order", () => {
		expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
	});

	it("writes dates as ISO strings and drops undefined keys", () => {
		expect(
			canonicalJson({ at: new Date("2026-01-02T03:04:05Z"), x: undefined }),
		).toBe('{"at":"2026-01-02T03:04:05.000Z"}');
	});

	it("hashes to 32 bytes, equal for equal input and different otherwise", () => {
		const h = sha256(canonicalJson({ a: 1 }));
		expect(h).toHaveLength(32);
		expect(h.equals(sha256(canonicalJson({ a: 1 })))).toBe(true);
		expect(h.equals(sha256(canonicalJson({ a: 2 })))).toBe(false);
	});
});
