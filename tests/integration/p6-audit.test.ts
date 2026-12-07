import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey } from "../../src/api/keys.js";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
import { AUDIT_ACTIONS, audit } from "../../src/db/audit.js";
import { saveCredential } from "../../src/db/credentials.js";
import { upsertItems } from "../../src/db/items.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const GITHUB_TOKEN = "github_pat_auditFixtureToken_0123456789";
const GOOGLE_REFRESH = "1//auditFixtureRefreshToken_0123456789";
const ITEM_BODY = "TOP-SECRET item body that must never reach the audit log";

describe("p6 audit entries for keys, syncs and deletes", () => {
	let db: TestDb;
	const secrets: string[] = [GITHUB_TOKEN, GOOGLE_REFRESH, ITEM_BODY];
	const env = () => ({
		DATABASE_URL: db.url,
		HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
	});
	const cli = async (args: string[], token?: string) => {
		const out: string[] = [];
		const code = await main(args, env(), (l) => out.push(l), {
			readSecret: async () => token ?? "",
		});
		return { code, out: out.join("\n") };
	};
	const app = () =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
			enqueueSync: async () => "job-1",
			request: async () => ({
				status: 200,
				headers: new Headers(),
				body: Buffer.alloc(0),
			}),
		});

	async function rows(action?: string) {
		const { rows } = await db.pool.query(
			`SELECT workspace_id, actor, action, target, result, request_id
			 FROM audit_log WHERE ($1::text IS NULL OR action = $1) ORDER BY id`,
			[action ?? null],
		);
		return rows;
	}

	async function newKey(scope: "read" | "sync" | "admin") {
		const k = await createKey(db.pool, "ws_a", [scope]);
		secrets.push(k.key.slice(13));
		return k;
	}

	beforeAll(async () => {
		db = await createTestDb("auditwire");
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
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_gh', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub"]}'),
			 ('src_cal', 'ws_a', 'gcal', 'needs_reconnect', '{"account":"primary"}')`,
		);
		await saveCredential(
			db.pool,
			cipher,
			"ws_a",
			"src_cal",
			JSON.stringify({
				access_token: "ya29.auditFixtureAccess",
				refresh_token: GOOGLE_REFRESH,
				expires_at: new Date().toISOString(),
			}),
		);
		await upsertItems(db.pool, "ws_a", "src_gh", [
			{
				naturalKey: "octo/hub#1",
				kind: "issue",
				title: "t",
				body: ITEM_BODY,
				updatedAt: new Date(),
			},
		]);
	});

	it("knows every action it can write", () => {
		expect([...AUDIT_ACTIONS].sort()).toEqual(
			[
				"auth.failed",
				"credentials.rotated",
				"dead.replayed",
				"key.created",
				"key.revoked",
				"source.connected",
				"source.deleted",
				"source.needs_reconnect",
				"sync.requested",
			].sort(),
		);
	});

	it("CLI: key create and revoke, source add and delete each write one row as owner", async () => {
		const created = await cli(["key", "create", "ws_a", "--scopes", "read"]);
		const key =
			created.out.match(/hub_[0-9A-Za-z]{8}_[0-9A-Za-z]{32}/)?.[0] ?? "";
		secrets.push(key.slice(13));
		const prefix = key.slice(4, 12);
		await cli(["key", "revoke", prefix]);
		const added = await cli(
			[
				"source",
				"add",
				"github",
				"--workspace",
				"ws_a",
				"--repos",
				"octo/other",
				"--account",
				"octo-other",
			],
			GITHUB_TOKEN,
		);
		const newSource = added.out.match(/added source (\S+)/)?.[1];
		await cli(["source", "delete", "src_gh", "--workspace", "ws_a", "--yes"]);

		expect(await rows()).toEqual([
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "key.created",
				target: prefix,
				result: "ok",
				request_id: null,
			},
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "key.revoked",
				target: prefix,
				result: "ok",
				request_id: null,
			},
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.connected",
				target: newSource,
				result: "ok",
				request_id: null,
			},
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.deleted",
				target: "src_gh",
				result: "ok",
				request_id: null,
			},
		]);
	});

	it("API: a sync request writes one row with the key prefix and request id, refused or not", async () => {
		const syncKey = await newKey("sync");
		const a = app();
		const ok = await a.inject({
			method: "POST",
			url: "/v1/sources/src_gh/sync",
			headers: { authorization: `Bearer ${syncKey.key}` },
		});
		const refused = await a.inject({
			method: "POST",
			url: "/v1/sources/src_cal/sync",
			headers: { authorization: `Bearer ${syncKey.key}` },
		});
		expect([ok.statusCode, refused.statusCode]).toEqual([202, 409]);
		expect(await rows("sync.requested")).toEqual([
			{
				workspace_id: "ws_a",
				actor: syncKey.prefix,
				action: "sync.requested",
				target: "src_gh",
				result: "ok",
				request_id: ok.headers["x-request-id"],
			},
			{
				workspace_id: "ws_a",
				actor: syncKey.prefix,
				action: "sync.requested",
				target: "src_cal",
				result: "refused",
				request_id: refused.headers["x-request-id"],
			},
		]);
	});

	it("API: a delete writes one row with the key prefix and request id, in the delete's transaction", async () => {
		const adminKey = await newKey("admin");
		const res = await app().inject({
			method: "DELETE",
			url: "/v1/sources/src_cal",
			headers: { authorization: `Bearer ${adminKey.key}` },
		});
		expect(res.statusCode).toBe(200);
		expect(await rows("source.deleted")).toEqual([
			{
				workspace_id: "ws_a",
				actor: adminKey.prefix,
				action: "source.deleted",
				target: "src_cal",
				result: "ok",
				request_id: res.headers["x-request-id"],
			},
		]);
		// A delete that finds nothing writes nothing.
		await app().inject({
			method: "DELETE",
			url: "/v1/sources/src_cal",
			headers: { authorization: `Bearer ${adminKey.key}` },
		});
		expect(await rows("source.deleted")).toHaveLength(1);
	});

	it("leaves no audit row when a delete fails at commit", async () => {
		const adminKey = await newKey("admin");
		// Test-only: make the delete's transaction fail at COMMIT.
		await db.pool.query(`
			CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'refused at commit'; END $$;
			CREATE CONSTRAINT TRIGGER fail_at_commit AFTER DELETE ON sources
			DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit();`);
		try {
			const res = await app().inject({
				method: "DELETE",
				url: "/v1/sources/src_gh",
				headers: { authorization: `Bearer ${adminKey.key}` },
			});
			expect(res.statusCode).toBe(500);
			expect(await rows("source.deleted")).toEqual([]);
			const { rows: left } = await db.pool.query(
				"SELECT count(*)::int AS n FROM sources WHERE id = 'src_gh'",
			);
			expect(left[0].n).toBe(1);
		} finally {
			await db.pool.query(
				"DROP TRIGGER fail_at_commit ON sources; DROP FUNCTION fail_at_commit();",
			);
		}
	});

	it("rolls the audit row back with a failed action", async () => {
		const tx = await db.pool.connect();
		try {
			await tx.query("BEGIN");
			await audit(tx, {
				workspaceId: "ws_a",
				actor: "owner",
				action: "key.created",
				target: "x",
				result: "ok",
			});
			await tx.query("ROLLBACK");
		} finally {
			tx.release();
		}
		expect(await rows()).toEqual([]);
	});

	it("never writes a secret, token or item body into any audit row", async () => {
		// Exercise everything that audits, including failures.
		const syncKey = await newKey("sync");
		const adminKey = await newKey("admin");
		const a = app();
		await a.inject({
			method: "POST",
			url: "/v1/sources/src_gh/sync",
			headers: { authorization: `Bearer ${syncKey.key}` },
		});
		await a.inject({
			method: "POST",
			url: "/v1/sources/src_gh/sync",
			headers: {
				authorization: `Bearer ${syncKey.key.slice(0, 13)}${"x".repeat(32)}`,
			},
		});
		await a.inject({
			method: "DELETE",
			url: "/v1/sources/src_gh",
			headers: { authorization: `Bearer ${adminKey.key}` },
		});
		const added = await cli(
			["source", "add", "github", "--workspace", "ws_a", "--repos", "octo/x"],
			GITHUB_TOKEN,
		);
		expect(added.code).toBe(0);
		expect((await cli(["rotate-credentials"])).code).toBe(0);

		const all = JSON.stringify(await rows());
		expect((await rows()).length).toBeGreaterThanOrEqual(5);
		for (const secret of secrets) {
			expect(all, "an audit row leaked a secret").not.toContain(secret);
		}
	});
});
