import { createHash, randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
import { issueConnectToken } from "../../src/db/connect-tokens.js";
import { migrate } from "../../src/db/migrate.js";
import { createLogger } from "../../src/log.js";
import { loadCodeVerifier } from "../../src/oauth/google.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const PUBLIC_URL = "https://hub.example.test";
const CLIENT_ID = "fixture-client.apps.googleusercontent.com";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const TEN_MINUTES = 10 * 60_000;

const base64url = (b: Buffer) => b.toString("base64url");

describe("p3 Google OAuth start", () => {
	let db: TestDb;
	const logLines: string[] = [];
	const logger = createLogger(
		{ level: "debug" },
		new Writable({
			write(chunk, _enc, cb) {
				logLines.push(chunk.toString());
				cb();
			},
		}),
	);
	const app = (
		{ googleClientId }: { googleClientId?: string } = {
			googleClientId: CLIENT_ID,
		},
	) =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: PUBLIC_URL,
			googleClientId,
			logger,
		});
	const start = (token: string, headers: Record<string, string> = {}) =>
		app().inject({
			method: "GET",
			url: `/oauth/google/start?token=${encodeURIComponent(token)}`,
			headers,
		});

	async function count(sql: string): Promise<number> {
		const { rows } = await db.pool.query(sql);
		return rows[0].n;
	}

	beforeAll(async () => {
		db = await createTestDb("oauthstart");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		logLines.length = 0;
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
	});

	describe("cli connect google", () => {
		const env = () => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
			HUB_PUBLIC_URL: PUBLIC_URL,
		});

		it("prints a one-time start link and stores only the token's hash", async () => {
			const out: string[] = [];
			const before = Date.now();
			expect(
				await main(["connect", "google", "--workspace", "ws_a"], env(), (l) =>
					out.push(l),
				),
			).toBe(0);
			const link = out.join("\n").match(/https:\/\/\S+/)?.[0] ?? "";
			const url = new URL(link);
			expect(url.origin + url.pathname).toBe(
				`${PUBLIC_URL}/oauth/google/start`,
			);
			const token = url.searchParams.get("token") ?? "";
			expect(token).toMatch(/^hubct_[A-Za-z0-9_-]{43}$/);

			const { rows } = await db.pool.query(
				"SELECT workspace_id, token_hash, expires_at, used_at FROM connect_tokens",
			);
			expect(rows).toHaveLength(1);
			expect(rows[0].workspace_id).toBe("ws_a");
			expect(rows[0].token_hash).toEqual(
				createHash("sha256").update(token).digest(),
			);
			expect(rows[0].used_at).toBeNull();
			const ttl = rows[0].expires_at.getTime() - before;
			expect(ttl).toBeGreaterThan(TEN_MINUTES - 5_000);
			expect(ttl).toBeLessThanOrEqual(TEN_MINUTES + 5_000);

			expect(
				await count(
					"SELECT count(*)::int AS n FROM audit_log WHERE action = 'connect_token.issued' AND workspace_id = 'ws_a'",
				),
			).toBe(1);
		});

		it("reports an unknown workspace", async () => {
			const out: string[] = [];
			expect(
				await main(["connect", "google", "--workspace", "ws_x"], env(), (l) =>
					out.push(l),
				),
			).toBe(1);
			expect(out).toEqual(["workspace ws_x not found"]);
		});
	});

	describe("GET /oauth/google/start", () => {
		it("redirects to Google with PKCE S256, read-only scope and offline access", async () => {
			const token = await issueConnectToken(db.pool, "ws_a");
			const res = await start(token);
			expect(res.statusCode).toBe(302);
			const to = new URL(res.headers.location as string);
			expect(to.origin + to.pathname).toBe(AUTH_URL);
			const p = Object.fromEntries(to.searchParams);
			expect(p).toMatchObject({
				response_type: "code",
				client_id: CLIENT_ID,
				redirect_uri: `${PUBLIC_URL}/oauth/google/callback`,
				scope: SCOPE,
				access_type: "offline",
				prompt: "consent",
				code_challenge_method: "S256",
			});
			expect(Object.keys(p).sort()).toEqual(
				[
					"access_type",
					"client_id",
					"code_challenge",
					"code_challenge_method",
					"prompt",
					"redirect_uri",
					"response_type",
					"scope",
					"state",
				].sort(),
			);
		});

		it("uses a 32-byte random state, stored with an encrypted verifier that matches the challenge", async () => {
			const before = Date.now();
			const res = await start(await issueConnectToken(db.pool, "ws_a"));
			const p = new URL(res.headers.location as string).searchParams;
			const state = p.get("state") ?? "";
			expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(Buffer.from(state, "base64url")).toHaveLength(32);

			const { rows } = await db.pool.query(
				"SELECT workspace_id, code_verifier_enc, expires_at, used_at FROM oauth_states WHERE state = $1",
				[state],
			);
			expect(rows).toHaveLength(1);
			expect(rows[0].workspace_id).toBe("ws_a");
			expect(rows[0].used_at).toBeNull();
			const ttl = rows[0].expires_at.getTime() - before;
			expect(ttl).toBeGreaterThan(TEN_MINUTES - 5_000);
			expect(ttl).toBeLessThanOrEqual(TEN_MINUTES + 5_000);

			const verifier = await loadCodeVerifier(db.pool, cipher, state);
			expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
			// Encrypted at rest: the plaintext verifier isn't in the stored bytes.
			expect(rows[0].code_verifier_enc.includes(verifier as string)).toBe(
				false,
			);
			expect(p.get("code_challenge")).toBe(
				base64url(
					createHash("sha256")
						.update(verifier as string)
						.digest(),
				),
			);
		});

		it("never reuses a state or verifier", async () => {
			const a = new URL(
				(await start(await issueConnectToken(db.pool, "ws_a"))).headers
					.location as string,
			).searchParams;
			const b = new URL(
				(await start(await issueConnectToken(db.pool, "ws_a"))).headers
					.location as string,
			).searchParams;
			expect(a.get("state")).not.toBe(b.get("state"));
			expect(a.get("code_challenge")).not.toBe(b.get("code_challenge"));
		});

		it("takes the redirect URI from config, never from the request", async () => {
			const res = await start(await issueConnectToken(db.pool, "ws_a"), {
				host: "evil.example.com",
				"x-forwarded-host": "evil.example.com",
			});
			const p = new URL(res.headers.location as string).searchParams;
			expect(p.get("redirect_uri")).toBe(`${PUBLIC_URL}/oauth/google/callback`);
		});

		it("accepts a connect token only once", async () => {
			const token = await issueConnectToken(db.pool, "ws_a");
			expect((await start(token)).statusCode).toBe(302);
			const again = await start(token);
			expect(again.statusCode).toBe(401);
			expect(await count("SELECT count(*)::int AS n FROM oauth_states")).toBe(
				1,
			);
		});

		it("refuses an expired connect token", async () => {
			const token = await issueConnectToken(db.pool, "ws_a");
			await db.pool.query(
				"UPDATE connect_tokens SET expires_at = now() - interval '1 second'",
			);
			const res = await start(token);
			expect(res.statusCode).toBe(401);
			expect(res.json()).toMatchObject({
				ok: false,
				data: null,
				error: { code: "UNAUTHENTICATED" },
			});
			expect(await count("SELECT count(*)::int AS n FROM oauth_states")).toBe(
				0,
			);
		});

		it("refuses a missing or unknown token, audits it and never echoes it", async () => {
			const unknown = `hubct_${base64url(randomBytes(32))}`;
			const res = await start(unknown);
			expect(res.statusCode).toBe(401);
			expect(res.body).not.toContain(unknown);
			const missing = await app().inject({
				method: "GET",
				url: "/oauth/google/start",
			});
			expect(missing.statusCode).toBe(401);
			expect(
				await count(
					"SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.failed' AND result = 'denied'",
				),
			).toBe(2);
		});

		it("keeps the connect token out of logs", async () => {
			const token = await issueConnectToken(db.pool, "ws_a");
			await start(token);
			await start(token);
			expect(logLines.join("")).not.toContain(token);
		});

		it("answers 503 without using the token when Google isn't configured", async () => {
			const token = await issueConnectToken(db.pool, "ws_a");
			const res = await app({}).inject({
				method: "GET",
				url: `/oauth/google/start?token=${token}`,
			});
			expect(res.statusCode).toBe(503);
			expect(res.json().error.code).toBe("UNAVAILABLE");
			expect((await start(token)).statusCode).toBe(302);
		});
	});
});
