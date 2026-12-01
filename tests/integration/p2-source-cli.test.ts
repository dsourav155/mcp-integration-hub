import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
import { loadCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const KEY = randomBytes(32);
const TOKEN = "github_pat_dummyTokenForTests_0123456789";

describe("p2 cli source add github", () => {
	let db: TestDb;
	const env = () => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
	});

	async function add(args: string[], token = TOKEN) {
		const out: string[] = [];
		let prompted = 0;
		const code = await main(
			["source", "add", "github", ...args],
			env(),
			(l) => out.push(l),
			{
				readSecret: async () => {
					prompted++;
					return token;
				},
			},
		);
		return { code, out, prompted };
	}

	beforeAll(async () => {
		db = await createTestDb("sourcecli");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
	});

	it("adds a source, stores the token encrypted and audits it", async () => {
		const { code, out, prompted } = await add([
			"--workspace",
			"ws_a",
			"--repos",
			"octo/hub,octo/docs",
		]);
		expect(code).toBe(0);
		expect(prompted).toBe(1);
		const { rows } = await db.pool.query(
			"SELECT id, kind, status, settings FROM sources",
		);
		expect(rows).toEqual([
			{
				id: expect.any(String),
				kind: "github",
				status: "new",
				settings: { account: "octo", repos: ["octo/hub", "octo/docs"] },
			},
		]);
		const id = rows[0].id;
		expect(out).toEqual([`added source ${id} (github: octo/hub, octo/docs)`]);
		expect(out.join("")).not.toContain(TOKEN);

		const cred = await db.pool.query("SELECT ciphertext FROM credentials");
		expect(cred.rows[0].ciphertext.includes(TOKEN)).toBe(false);
		const cipher = createCipher([{ kid: "k1", key: KEY }]);
		expect(await loadCredential(db.pool, cipher, "ws_a", id)).toBe(TOKEN);

		const audit = await db.pool.query(
			"SELECT workspace_id, actor, action, target, result FROM audit_log",
		);
		expect(audit.rows).toEqual([
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.connected",
				target: id,
				result: "ok",
			},
		]);
	});

	it("validates arguments before asking for the token", async () => {
		for (const args of [
			["--workspace", "ws_a"],
			["--workspace", "ws_a", "--repos", "not-a-repo"],
			["--workspace", "ws_a", "--repos", "o/r;rm -rf"],
			["--workspace", "ws_a", "--repos", "octo/.."],
			["--workspace", "ws_a", "--repos", "octo/."],
			["--repos", "o/r"],
			[
				"--workspace",
				"ws_a",
				"--repos",
				Array.from({ length: 11 }, (_, i) => `o/r${i}`).join(","),
			],
		]) {
			const { code, prompted } = await add(args);
			expect(code).toBe(2);
			expect(prompted).toBe(0);
		}
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM sources",
		);
		expect(rows[0].n).toBe(0);
	});

	it("reports an unknown workspace and stores nothing", async () => {
		const { code, out } = await add(["--workspace", "ws_x", "--repos", "o/r"]);
		expect(code).toBe(1);
		expect(out).toEqual(["workspace ws_x not found"]);
		const { rows } = await db.pool.query(
			"SELECT (SELECT count(*) FROM sources)::int AS s, (SELECT count(*) FROM credentials)::int AS c",
		);
		expect(rows[0]).toEqual({ s: 0, c: 0 });
	});

	it("refuses a second source for the same account", async () => {
		await add(["--workspace", "ws_a", "--repos", "octo/hub"]);
		const { code, out } = await add([
			"--workspace",
			"ws_a",
			"--repos",
			"octo/docs",
		]);
		expect(code).toBe(1);
		expect(out).toEqual(["a github source for account octo already exists"]);
	});

	it("rejects a token with whitespace", async () => {
		const { code, out } = await add(
			["--workspace", "ws_a", "--repos", "o/r"],
			"two words",
		);
		expect(code).toBe(2);
		expect(out.join("")).not.toContain("two words");
	});
});
