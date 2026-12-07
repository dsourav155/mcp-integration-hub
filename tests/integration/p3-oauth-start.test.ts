import { createHash, randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey } from "../../src/api/keys.js";
import { main } from "../../src/cli.js";
import { createCipher } from "../../src/core/crypto.js";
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

// Starting a Google connection: an admin API key asks the API for a consent
// URL, or the owner's CLI prints one directly.
describe("p3 Google OAuth start", () => {
	let db: TestDb;
	let adminKey: string;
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
	const start = async (headers: Record<string, string> = {}, a = app()) =>
		a.inject({
			method: "POST",
			url: "/v1/connect/google",
			headers: { authorization: `Bearer ${adminKey}`, ...headers },
		});
	const consentUrl = async (headers: Record<string, string> = {}) => {
		const res = await start(headers);
		expect(res.statusCode).toBe(200);
		return new URL(res.json().data.consent_url as string);
	};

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
		adminKey = (await createKey(db.pool, "ws_a", ["admin"])).key;
	});

	describe("cli connect google", () => {
		const env = (clientId: string | undefined = CLIENT_ID) => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
			HUB_PUBLIC_URL: PUBLIC_URL,
			...(clientId ? { GOOGLE_CLIENT_ID: clientId } : {}),
		});

		it("prints the Google consent URL directly and stores its state", async () => {
			const out: string[] = [];
			expect(
				await main(["connect", "google", "--workspace", "ws_a"], env(), (l) =>
					out.push(l),
				),
			).toBe(0);
			const link = out.join("\n").match(/https:\/\/\S+/)?.[0] ?? "";
			const url = new URL(link);
			expect(url.origin + url.pathname).toBe(AUTH_URL);
			const state = url.searchParams.get("state") ?? "";
			const { rows } = await db.pool.query(
				"SELECT workspace_id FROM oauth_states WHERE state = $1",
				[state],
			);
			expect(rows).toEqual([{ workspace_id: "ws_a" }]);
			expect(out.join("\n")).toMatch(/10 minutes/);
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

		it("explains when Google isn't configured", async () => {
			const out: string[] = [];
			expect(
				await main(["connect", "google", "--workspace", "ws_a"], env(""), (l) =>
					out.push(l),
				),
			).toBe(1);
			expect(out.join("\n")).toMatch(/GOOGLE_CLIENT_ID/);
			expect(await count("SELECT count(*)::int AS n FROM oauth_states")).toBe(
				0,
			);
		});
	});

	describe("POST /v1/connect/google", () => {
		it("returns a Google URL with PKCE S256, read-only scope and offline access", async () => {
			const to = await consentUrl();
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
			const p = (await consentUrl()).searchParams;
			const state = p.get("state") ?? "";
			expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(Buffer.from(state, "base64url")).toHaveLength(32);

			const { rows } = await db.pool.query(
				"SELECT workspace_id, code_verifier_enc, expires_at, used_at FROM oauth_states WHERE state = $1",
				[state],
			);
			expect(rows).toHaveLength(1);
			// The key's workspace, never one named in the request.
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
			const a = (await consentUrl()).searchParams;
			const b = (await consentUrl()).searchParams;
			expect(a.get("state")).not.toBe(b.get("state"));
			expect(a.get("code_challenge")).not.toBe(b.get("code_challenge"));
		});

		it("takes the redirect URI from config, never from the request", async () => {
			const p = (
				await consentUrl({
					host: "evil.example.com",
					"x-forwarded-host": "evil.example.com",
				})
			).searchParams;
			expect(p.get("redirect_uri")).toBe(`${PUBLIC_URL}/oauth/google/callback`);
		});

		it("keeps the API key out of logs", async () => {
			await start();
			expect(logLines.join("")).not.toContain(adminKey.slice(13));
		});

		it("answers 503 when Google isn't configured, storing nothing", async () => {
			const res = await start({}, app({}));
			expect(res.statusCode).toBe(503);
			expect(res.json().error.code).toBe("UNAVAILABLE");
			expect(await count("SELECT count(*)::int AS n FROM oauth_states")).toBe(
				0,
			);
		});
	});
});
