import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
import { loadCredential, saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const OLD = "github_pat_oldRevokedTokenForTests_000";
const NEW = "github_pat_newTokenForTests_0123456789";

// After a token is revoked or leaked, the source takes a new one and keeps
// its items, cursor and history.
describe("p8 cli source reconnect", () => {
	let db: TestDb;
	const env = () => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
	});

	async function reconnect(args: string[], token = NEW) {
		const out: string[] = [];
		let prompted = 0;
		const code = await main(
			["source", "reconnect", ...args],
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
		db = await createTestDb("reconnect");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A'), ('ws_b', 'B')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings, last_error)
			 VALUES ('src_gh', 'ws_a', 'github', 'needs_reconnect',
			         '{"account":"octo","repos":["octo/hub"]}',
			         'GitHub rejected the token (401); reconnect the source'),
			        ('src_cal', 'ws_a', 'gcal', 'healthy', '{"account":"primary"}', NULL)`,
		);
		await saveCredential(db.pool, cipher, "ws_a", "src_gh", OLD);
		await db.pool.query(
			`INSERT INTO items (id, workspace_id, source_id, kind, natural_key, title,
			   updated_at, content_hash)
			 VALUES ('it_1', 'ws_a', 'src_gh', 'issue', 'octo/hub#1', 'kept',
			         now(), '\\x00')`,
		);
	});

	it("stores the new token, clears the error, keeps the data and audits it", async () => {
		const { code, out, prompted } = await reconnect([
			"src_gh",
			"--workspace",
			"ws_a",
		]);
		expect(code).toBe(0);
		expect(prompted).toBe(1);
		expect(out).toEqual(["reconnected source src_gh (github: octo/hub)"]);
		expect(out.join("")).not.toContain(NEW);

		expect(await loadCredential(db.pool, cipher, "ws_a", "src_gh")).toBe(NEW);
		const { rows } = await db.pool.query(
			"SELECT status, last_error, settings FROM sources WHERE id = 'src_gh'",
		);
		expect(rows[0]).toEqual({
			status: "new",
			last_error: null,
			settings: { account: "octo", repos: ["octo/hub"] },
		});
		const items = await db.pool.query("SELECT id FROM items");
		expect(items.rows).toEqual([{ id: "it_1" }]);

		const audit = await db.pool.query(
			"SELECT workspace_id, actor, action, target, result FROM audit_log",
		);
		expect(audit.rows).toEqual([
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.connected",
				target: "src_gh",
				result: "ok",
			},
		]);
	});

	it("checks the source before asking for a token", async () => {
		const cases: [string[], number, string | undefined][] = [
			[["src_gh"], 2, undefined],
			[["--workspace", "ws_a"], 2, undefined],
			[["src_nope", "--workspace", "ws_a"], 1, "source src_nope not found"],
			// Another workspace's source looks the same as a missing one.
			[["src_gh", "--workspace", "ws_b"], 1, "source src_gh not found"],
			[
				["src_cal", "--workspace", "ws_a"],
				1,
				"only GitHub sources take a token; reconnect a calendar with `connect google`",
			],
		];
		for (const [args, status, message] of cases) {
			const { code, out, prompted } = await reconnect(args);
			expect(code).toBe(status);
			expect(prompted).toBe(0);
			if (message) expect(out).toEqual([message]);
		}
		expect(await loadCredential(db.pool, cipher, "ws_a", "src_gh")).toBe(OLD);
		const audit = await db.pool.query(
			"SELECT count(*)::int AS n FROM audit_log",
		);
		expect(audit.rows[0].n).toBe(0);
	});

	it("rejects a token with whitespace and keeps the old one", async () => {
		const { code, out } = await reconnect(
			["src_gh", "--workspace", "ws_a"],
			"two words",
		);
		expect(code).toBe(2);
		expect(out.join("")).not.toContain("two words");
		expect(await loadCredential(db.pool, cipher, "ws_a", "src_gh")).toBe(OLD);
		const { rows } = await db.pool.query(
			"SELECT status FROM sources WHERE id = 'src_gh'",
		);
		expect(rows[0].status).toBe("needs_reconnect");
	});
});
