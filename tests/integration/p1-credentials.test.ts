import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { createCipher, DecryptError } from "../../src/core/crypto.js";
import {
	loadCredential,
	rotateCredentials,
	saveCredential,
} from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const k1 = { kid: "k1", key: randomBytes(32) };
const k2 = { kid: "k2", key: randomBytes(32) };
const SECRET = "gho_exampleTokenValue123";

describe("p1 stored credentials", () => {
	let db: TestDb;
	const v1 = createCipher([k1]);

	beforeAll(async () => {
		db = await createTestDb("credentials");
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
			`INSERT INTO sources (id, workspace_id, kind) VALUES
			 ('src_1', 'ws_a', 'github'), ('src_2', 'ws_a', 'gcal'), ('src_b', 'ws_b', 'github')`,
		);
	});

	it("stores only ciphertext and reads the plaintext back", async () => {
		await saveCredential(db.pool, v1, "ws_a", "src_1", SECRET);
		const { rows } = await db.pool.query(
			"SELECT kid, nonce, ciphertext, tag FROM credentials",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].kid).toBe("k1");
		expect(Buffer.concat([rows[0].ciphertext]).includes(SECRET)).toBe(false);
		expect(await loadCredential(db.pool, v1, "ws_a", "src_1")).toBe(SECRET);
	});

	it("returns null for a source with no credential or in another workspace", async () => {
		await saveCredential(db.pool, v1, "ws_b", "src_b", SECRET);
		expect(await loadCredential(db.pool, v1, "ws_a", "src_1")).toBeNull();
		expect(await loadCredential(db.pool, v1, "ws_a", "src_b")).toBeNull();
	});

	it("refuses to save for a source in another workspace", async () => {
		await expect(
			saveCredential(db.pool, v1, "ws_a", "src_b", SECRET),
		).rejects.toThrow(/not found/);
	});

	it("cannot decrypt a ciphertext copied onto another source", async () => {
		await saveCredential(db.pool, v1, "ws_a", "src_1", SECRET);
		await db.pool.query(
			`INSERT INTO credentials (source_id, kid, nonce, ciphertext, tag)
			 SELECT 'src_2', kid, nonce, ciphertext, tag FROM credentials WHERE source_id = 'src_1'`,
		);
		await expect(
			loadCredential(db.pool, v1, "ws_a", "src_2"),
		).rejects.toBeInstanceOf(DecryptError);
	});

	it("re-encrypts old-key credentials with the active key, once, with an audit row", async () => {
		await saveCredential(db.pool, v1, "ws_a", "src_1", SECRET);
		await saveCredential(db.pool, v1, "ws_b", "src_b", "other-secret");
		const v2 = createCipher([k2, k1]);

		expect(await rotateCredentials(db.pool, v2)).toBe(2);
		expect(await rotateCredentials(db.pool, v2)).toBe(0);

		const onlyK2 = createCipher([k2]);
		expect(await loadCredential(db.pool, onlyK2, "ws_a", "src_1")).toBe(SECRET);
		expect(await loadCredential(db.pool, onlyK2, "ws_b", "src_b")).toBe(
			"other-secret",
		);
		const audit = await db.pool.query(
			"SELECT actor, action, target, result FROM audit_log ORDER BY id",
		);
		expect(audit.rows).toEqual([
			{
				actor: "owner",
				action: "credentials.rotated",
				target: "k2",
				result: "ok: 2",
			},
			{
				actor: "owner",
				action: "credentials.rotated",
				target: "k2",
				result: "ok: 0",
			},
		]);
	});

	describe("cli", () => {
		const env = () => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k2:${k2.key.toString("base64")},k1:${k1.key.toString("base64")}`,
		});

		it("rotate-credentials re-encrypts and reports the count", async () => {
			await saveCredential(db.pool, v1, "ws_a", "src_1", SECRET);
			const out: string[] = [];
			const code = await main(["rotate-credentials"], env(), (l) =>
				out.push(l),
			);
			expect(code).toBe(0);
			expect(out).toEqual(["re-encrypted 1 credential(s) with key k2"]);
			expect(out.join("")).not.toContain(SECRET);
		});

		it("rejects an unknown command with usage and exit code 2", async () => {
			const out: string[] = [];
			expect(await main(["nope"], env(), (l) => out.push(l))).toBe(2);
			expect(out.join("\n")).toMatch(/usage/);
		});
	});
});
