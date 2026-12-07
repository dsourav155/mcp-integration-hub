import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	authenticate,
	createKey,
	KEY_FORMAT,
	listKeys,
	revokeKey,
} from "../../src/api/keys.js";
import { main } from "../../src/cli.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

describe("p6 hashed, workspace-scoped API keys", () => {
	let db: TestDb;
	const env = () => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 7).toString("base64")}`,
	});

	async function cli(args: string[]) {
		const out: string[] = [];
		const code = await main(args, env(), (l) => out.push(l));
		return { code, out: out.join("\n") };
	}

	async function keyRows() {
		const { rows } = await db.pool.query("SELECT * FROM api_keys");
		return rows;
	}

	beforeAll(async () => {
		db = await createTestDb("apikeys");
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
	});

	it("creates a key in the documented format and stores only its prefix and hash", async () => {
		const { key, prefix } = await createKey(db.pool, "ws_a", ["read", "sync"]);
		expect(key).toMatch(KEY_FORMAT);
		expect(key).toMatch(/^hub_[0-9A-Za-z]{8}_[0-9A-Za-z]{32}$/);
		expect(key.slice(4, 12)).toBe(prefix);

		const [row] = await keyRows();
		const secret = key.slice(13);
		expect(row.prefix).toBe(prefix);
		expect(row.secret_hash).toEqual(
			createHash("sha256").update(secret).digest(),
		);
		expect(row.scopes).toEqual(["read", "sync"]);
		expect(JSON.stringify(row)).not.toContain(secret);
	});

	it("never repeats a key", async () => {
		const keys = new Set<string>();
		for (let i = 0; i < 50; i++) {
			keys.add((await createKey(db.pool, "ws_a", ["read"])).key);
		}
		expect(keys.size).toBe(50);
	});

	it("rejects unknown or empty scopes", async () => {
		await expect(createKey(db.pool, "ws_a", [])).rejects.toThrow(/scope/);
		await expect(
			createKey(db.pool, "ws_a", ["read", "root" as "read"]),
		).rejects.toThrow(/scope/);
	});

	it("authenticates a valid bearer key with its workspace and scopes", async () => {
		const { key, prefix } = await createKey(db.pool, "ws_b", ["read", "admin"]);
		expect(await authenticate(db.pool, `Bearer ${key}`)).toEqual({
			keyId: expect.any(String),
			prefix,
			workspaceId: "ws_b",
			scopes: ["read", "admin"],
		});
	});

	it("refuses wrong, unknown, malformed and missing keys alike", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const wrongSecret = `${key.slice(0, 13)}${"A".repeat(32)}`;
		const unknownPrefix = `hub_ZZZZZZZZ_${key.slice(13)}`;
		for (const header of [
			`Bearer ${wrongSecret}`,
			`Bearer ${unknownPrefix}`,
			`Bearer ${key}x`,
			`Bearer ${key.slice(0, -1)}`,
			key,
			`Basic ${key}`,
			`Bearer hub_short_key`,
			"",
			undefined,
		]) {
			expect(await authenticate(db.pool, header), String(header)).toBeNull();
		}
	});

	it("refuses a revoked key on the very next request", async () => {
		const { key, prefix } = await createKey(db.pool, "ws_a", ["read"]);
		expect(await authenticate(db.pool, `Bearer ${key}`)).not.toBeNull();
		expect(await revokeKey(db.pool, prefix)).toEqual({ workspaceId: "ws_a" });
		expect(await authenticate(db.pool, `Bearer ${key}`)).toBeNull();
		// Revoking twice is a no-op.
		expect(await revokeKey(db.pool, prefix)).toBeNull();
	});

	it("records last use at most once a minute", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		expect((await keyRows())[0].last_used_at).toBeNull();
		await authenticate(db.pool, `Bearer ${key}`);
		const first = (await keyRows())[0].last_used_at;
		expect(first).toBeInstanceOf(Date);
		await authenticate(db.pool, `Bearer ${key}`);
		expect((await keyRows())[0].last_used_at).toEqual(first);

		await db.pool.query(
			"UPDATE api_keys SET last_used_at = now() - interval '2 minutes'",
		);
		await authenticate(db.pool, `Bearer ${key}`);
		expect((await keyRows())[0].last_used_at.getTime()).toBeGreaterThan(
			first.getTime() - 1,
		);
	});

	it("lists a workspace's keys by prefix only", async () => {
		const a = await createKey(db.pool, "ws_a", ["read"]);
		await createKey(db.pool, "ws_b", ["admin"]);
		const list = await listKeys(db.pool, "ws_a");
		expect(list).toEqual([
			{
				prefix: a.prefix,
				scopes: ["read"],
				createdAt: expect.any(Date),
				lastUsedAt: null,
				revokedAt: null,
			},
		]);
		expect(JSON.stringify(list)).not.toContain(a.key.slice(13));
	});

	describe("cli", () => {
		it("creates a workspace", async () => {
			const { code, out } = await cli(["workspace", "create", "Side project"]);
			expect(code).toBe(0);
			const id = out.match(/^created workspace (\S+) \(Side project\)$/)?.[1];
			expect(id).toBeDefined();
			const { rows } = await db.pool.query(
				"SELECT name FROM workspaces WHERE id = $1",
				[id],
			);
			expect(rows).toEqual([{ name: "Side project" }]);
		});

		it("prints a new key once, audits it without the secret, lists prefixes, revokes", async () => {
			const created = await cli([
				"key",
				"create",
				"ws_a",
				"--scopes",
				"read,sync",
			]);
			expect(created.code).toBe(0);
			const key =
				created.out.match(/hub_[0-9A-Za-z]{8}_[0-9A-Za-z]{32}/)?.[0] ?? "";
			expect(key).not.toBe("");
			expect(created.out).toMatch(/shown once/i);
			const prefix = key.slice(4, 12);

			const listed = await cli(["key", "list", "ws_a"]);
			expect(listed.code).toBe(0);
			expect(listed.out).toContain(prefix);
			expect(listed.out).toContain("read,sync");
			expect(listed.out).not.toContain(key.slice(13));

			const revoked = await cli(["key", "revoke", prefix]);
			expect(revoked.code).toBe(0);
			expect(await authenticate(db.pool, `Bearer ${key}`)).toBeNull();
			expect((await cli(["key", "list", "ws_a"])).out).toMatch(/revoked/);

			const { rows } = await db.pool.query(
				"SELECT workspace_id, actor, action, target, result FROM audit_log ORDER BY id",
			);
			expect(rows).toEqual([
				{
					workspace_id: "ws_a",
					actor: "owner",
					action: "key.created",
					target: prefix,
					result: "ok",
				},
				{
					workspace_id: "ws_a",
					actor: "owner",
					action: "key.revoked",
					target: prefix,
					result: "ok",
				},
			]);
			expect(JSON.stringify(rows)).not.toContain(key.slice(13));
		});

		it("refuses bad input", async () => {
			expect(
				(await cli(["key", "create", "ws_a", "--scopes", "root"])).code,
			).toBe(2);
			expect(
				(await cli(["key", "create", "ws_nope", "--scopes", "read"])).out,
			).toMatch(/workspace ws_nope not found/);
			expect((await cli(["key", "revoke", "ZZZZZZZZ"])).code).toBe(1);
			expect((await cli(["workspace", "create", ""])).code).toBe(2);
			expect(await keyRows()).toEqual([]);
		});
	});
});
