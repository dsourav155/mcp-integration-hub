import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/index.js";

describe("p0 skeleton", () => {
	it("exports a non-empty VERSION string", () => {
		expect(typeof VERSION).toBe("string");
		expect(VERSION.length).toBeGreaterThan(0);
	});

	it("VERSION matches package.json", () => {
		const pkg = JSON.parse(
			readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
		) as { version: string };

		expect(VERSION).toBe(pkg.version);
	});
});
