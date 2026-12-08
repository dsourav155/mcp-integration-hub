import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Both scripts act on the production database, so they check DATABASE_URL
// before connecting to anything.
const NEON = "postgres://u:p@ep-quiet-sky-123.eu-central-1.aws.neon.tech/hub";

function run(cmd: string, args: string[], env: Record<string, string>) {
	return spawnSync(cmd, args, {
		env: { PATH: process.env.PATH ?? "", ...env },
		encoding: "utf8",
		input: "",
		timeout: 10_000,
	});
}

const refusals: [string, Record<string, string>, string][] = [
	["no DATABASE_URL", {}, "set DATABASE_URL"],
	["a value that isn't a URL", { DATABASE_URL: "not a url" }, "not a URL"],
	[
		"the local database",
		{ DATABASE_URL: "postgres://hub:hub@127.0.0.1:5432/hub" },
		"sslmode=require",
	],
	[
		"a URL without TLS",
		{ DATABASE_URL: `${NEON}?sslmode=disable` },
		"sslmode=require",
	],
	[
		"a URL that only prefers TLS",
		{ DATABASE_URL: `${NEON}?sslmode=prefer` },
		"sslmode=require",
	],
	[
		"a pooled connection",
		{
			DATABASE_URL:
				"postgres://u:p@ep-quiet-sky-123-pooler.eu-central-1.aws.neon.tech/hub?sslmode=require",
		},
		"direct connection",
	],
];

describe("p9 production migration refuses unsafe targets", () => {
	it.each(refusals)("refuses %s", (_name, env, message) => {
		const r = run(process.execPath, ["scripts/migrate-prod.mjs"], env);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(message);
		expect(r.stdout).toBe("");
	});
});

describe("p9 backup refuses unsafe targets", () => {
	const dir = mkdtempSync(join(tmpdir(), "hub-backup-test-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it.each(refusals)("refuses %s and writes no file", (_name, env, message) => {
		const r = run("bash", ["scripts/backup.sh"], { ...env, BACKUP_DIR: dir });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(message);
		expect(readdirSync(dir)).toEqual([]);
	});
});
