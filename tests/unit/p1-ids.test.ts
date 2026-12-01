import { describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";

describe("p1 ids", () => {
	it("returns a 26-character ULID", () => {
		expect(newId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
	});

	it("sorts in creation order, even within one millisecond", () => {
		const ids = Array.from({ length: 1000 }, () => newId());
		expect([...ids].sort()).toEqual(ids);
		expect(new Set(ids).size).toBe(1000);
	});
});
