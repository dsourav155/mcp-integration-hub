import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The load test creates and drops its own database, so it must never be
// pointed at anything but the local one.
function runLoad(url: string) {
	return spawnSync(process.execPath, ["scripts/load.mjs"], {
		env: { PATH: process.env.PATH, TEST_DATABASE_URL: url },
		encoding: "utf8",
		timeout: 10_000,
	});
}

describe("p8 the load test only runs locally", () => {
	it.each([
		"postgres://u:p@ep-quiet-sky-123.eu-central-1.aws.neon.tech/hub",
		"postgres://u:p@db.example.com:5432/hub",
		"postgres://u:p@127.0.0.1.example.com:5432/hub",
		"not a url",
	])("refuses %s before connecting", (url) => {
		const run = runLoad(url);
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("only runs against the local database");
		expect(run.stdout).toBe("");
	});
});
