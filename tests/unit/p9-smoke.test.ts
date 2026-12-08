import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript script, no type declarations
import { lastProcessed, sign } from "../../scripts/smoke.mjs";

const ENV = {
	HUB_URL: "https://hub.example.test",
	INGRESS_URL: "https://ingress.example.test",
	HUB_SMOKE_KEY: "hub_abcdefgh_secretpart",
	WEBHOOK_TEST_SECRET: "s".repeat(64),
};

function run(env: Record<string, string>) {
	return spawnSync(process.execPath, ["scripts/smoke.mjs"], {
		env: { PATH: process.env.PATH ?? "", ...env },
		encoding: "utf8",
		timeout: 10_000,
	});
}

describe("p9 smoke test setup", () => {
	it("names every missing setting and stops before any request", () => {
		const r = run({ HUB_URL: ENV.HUB_URL });
		expect(r.status).toBe(1);
		for (const name of [
			"INGRESS_URL",
			"HUB_SMOKE_KEY",
			"WEBHOOK_TEST_SECRET",
		]) {
			expect(r.stderr).toContain(name);
		}
		expect(r.stderr).not.toContain("HUB_URL,");
		expect(r.stdout).toBe("");
	});

	it.each([
		["plain http to a remote host", { HUB_URL: "http://hub.example.test" }],
		["not a URL", { INGRESS_URL: "hub" }],
	])("refuses %s", (_name, override) => {
		const r = run({ ...ENV, ...override });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("https");
		expect(r.stdout).toBe("");
	});

	it("never prints the key or the secret", () => {
		const r = run({ ...ENV, HUB_URL: "http://hub.example.test" });
		expect(r.stderr + r.stdout).not.toContain("secretpart");
		expect(r.stderr + r.stdout).not.toContain("s".repeat(64));
	});
});

describe("p9 smoke helpers", () => {
	it("signs timestamp.body with HMAC-SHA256, as the intake checks", () => {
		const expected = createHmac("sha256", "k")
			.update('1765270000.{"a":1}')
			.digest("hex");
		expect(sign("k", "1765270000", '{"a":1}')).toBe(`sha256=${expected}`);
	});

	it("reads a provider's last processed time from the status page", () => {
		const html =
			'<h2>Webhooks</h2><table><tbody><tr><td>github</td><td class="n">0</td><td class="n">0</td><td>2026-12-09T07:00:00.000Z</td></tr>' +
			'<tr><td>test</td><td class="n">0</td><td class="n">0</td><td>2026-12-09T09:30:00.000Z</td></tr></tbody></table>';
		expect(lastProcessed(html, "test")?.toISOString()).toBe(
			"2026-12-09T09:30:00.000Z",
		);
		expect(lastProcessed(html, "gcal")).toBeNull();
		expect(
			lastProcessed(
				'<tr><td>test</td><td class="n">1</td><td class="n">0</td><td>never</td></tr>',
				"test",
			),
		).toBeNull();
	});
});
