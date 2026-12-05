import { createHash, randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createCipher } from "../../src/core/crypto.js";
import { issueConnectToken } from "../../src/db/connect-tokens.js";
import { loadCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient } from "../../src/http/client.js";
import { createLogger } from "../../src/log.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { useMockServer } from "../helpers/msw.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const PUBLIC_URL = "https://hub.example.test";
const CLIENT_ID = "fixture-client.apps.googleusercontent.com";
const CLIENT_SECRET = "fixture-client-secret-0123456789";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const ACCESS = "ya29.fixtureAccessToken_0123456789";
const REFRESH = "1//fixtureRefreshToken_0123456789";
const CODE = "4/fixtureAuthCode_0123456789";

describe("p3 Google OAuth callback", () => {
	const server = useMockServer();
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
	const app = ({ secret }: { secret?: string } = { secret: CLIENT_SECRET }) =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: PUBLIC_URL,
			googleClientId: CLIENT_ID,
			googleClientSecret: () => secret,
			request: createHttpClient({ sleep: async () => {}, logger }),
			logger,
		});

	// Token endpoint: records each exchange (form fields) and answers with
	// the given status and body.
	function tokenEndpoint(
		status = 200,
		body: Record<string, unknown> = {
			access_token: ACCESS,
			refresh_token: REFRESH,
			expires_in: 3599,
			scope: SCOPE,
			token_type: "Bearer",
		},
	) {
		const calls: Record<string, string>[] = [];
		server.use(
			http.post(TOKEN_URL, async ({ request }) => {
				calls.push(
					Object.fromEntries(new URLSearchParams(await request.text())),
				);
				return HttpResponse.json(body, { status });
			}),
		);
		return calls;
	}

	// Runs the start route and returns the state and challenge it sent to Google.
	async function begin(ws = "ws_a") {
		const token = await issueConnectToken(db.pool, ws);
		const res = await app().inject({
			method: "GET",
			url: `/oauth/google/start?token=${token}`,
		});
		const p = new URL(res.headers.location as string).searchParams;
		return {
			state: p.get("state") ?? "",
			challenge: p.get("code_challenge") ?? "",
		};
	}

	const callback = (query: Record<string, string>, a = app()) =>
		a.inject({
			method: "GET",
			url: `/oauth/google/callback?${new URLSearchParams(query)}`,
		});

	async function rows(sql: string) {
		return (await db.pool.query(sql)).rows;
	}

	beforeAll(async () => {
		db = await createTestDb("oauthcb");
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

	it("exchanges the code with the PKCE verifier and stores the tokens encrypted", async () => {
		const calls = tokenEndpoint();
		const { state, challenge } = await begin();
		const before = Date.now();
		const res = await callback({ code: CODE, state, scope: SCOPE });
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body).toMatchObject({ ok: true, error: null });

		expect(calls).toHaveLength(1);
		const form = calls[0] as Record<string, string>;
		expect(form).toMatchObject({
			grant_type: "authorization_code",
			code: CODE,
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			redirect_uri: `${PUBLIC_URL}/oauth/google/callback`,
		});
		expect(
			createHash("sha256")
				.update(form.code_verifier ?? "")
				.digest("base64url"),
		).toBe(challenge);

		const [source] = await rows(
			"SELECT id, workspace_id, kind, status, settings FROM sources",
		);
		expect(source).toMatchObject({
			id: body.data.source_id,
			workspace_id: "ws_a",
			kind: "gcal",
			status: "new",
			settings: { account: "primary" },
		});

		const stored = JSON.parse(
			(await loadCredential(db.pool, cipher, "ws_a", source.id)) ?? "{}",
		);
		expect(stored).toMatchObject({
			access_token: ACCESS,
			refresh_token: REFRESH,
		});
		const expiresAt = Date.parse(stored.expires_at);
		expect(expiresAt).toBeGreaterThanOrEqual(before + 3_598_000);
		expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
		const [raw] = await rows("SELECT ciphertext FROM credentials");
		expect(raw.ciphertext.includes(REFRESH)).toBe(false);

		const [st] = await rows("SELECT used_at FROM oauth_states");
		expect(st.used_at).toBeInstanceOf(Date);
		expect(
			await rows(
				"SELECT workspace_id, actor, action, target, result FROM audit_log WHERE action = 'source.connected'",
			),
		).toEqual([
			{
				workspace_id: "ws_a",
				actor: "owner",
				action: "source.connected",
				target: source.id,
				result: "ok",
			},
		]);
	});

	it("never puts tokens, the code or the client secret in responses or logs", async () => {
		tokenEndpoint();
		const { state } = await begin();
		const res = await callback({ code: CODE, state, scope: SCOPE });
		await callback({ code: CODE, state, scope: SCOPE });
		const seen = res.body + logLines.join("");
		for (const secret of [ACCESS, REFRESH, CODE, CLIENT_SECRET]) {
			expect(seen).not.toContain(secret);
		}
	});

	it("refuses an unknown state without calling Google, and audits it", async () => {
		const calls = tokenEndpoint();
		await begin();
		const res = await callback({
			code: CODE,
			state: randomBytes(32).toString("base64url"),
		});
		expect(res.statusCode).toBe(401);
		expect(res.json()).toMatchObject({
			ok: false,
			error: { code: "UNAUTHENTICATED" },
		});
		expect(calls).toHaveLength(0);
		expect(await rows("SELECT id FROM sources")).toEqual([]);
		expect(
			await rows(
				"SELECT target FROM audit_log WHERE action = 'auth.failed' AND result = 'denied'",
			),
		).toEqual([{ target: "oauth.google.callback" }]);
	});

	it("refuses a reused state", async () => {
		const calls = tokenEndpoint();
		const { state } = await begin();
		expect((await callback({ code: CODE, state })).statusCode).toBe(200);
		expect((await callback({ code: CODE, state })).statusCode).toBe(401);
		expect(calls).toHaveLength(1);
	});

	it("refuses an expired state", async () => {
		const calls = tokenEndpoint();
		const { state } = await begin();
		await db.pool.query(
			"UPDATE oauth_states SET expires_at = now() - interval '1 second'",
		);
		expect((await callback({ code: CODE, state })).statusCode).toBe(401);
		expect(calls).toHaveLength(0);
		expect(await rows("SELECT id FROM sources")).toEqual([]);
	});

	it("rejects a callback without a code or state", async () => {
		const calls = tokenEndpoint();
		const { state } = await begin();
		expect((await callback({ state })).statusCode).toBe(422);
		expect((await callback({ code: CODE })).statusCode).toBe(422);
		expect(calls).toHaveLength(0);
	});

	it("records declined consent as used state and stores nothing", async () => {
		const calls = tokenEndpoint();
		const { state } = await begin();
		const res = await callback({ error: "access_denied", state });
		expect(res.statusCode).toBe(403);
		expect(res.json().error.code).toBe("FORBIDDEN");
		expect(calls).toHaveLength(0);
		const [st] = await rows("SELECT used_at FROM oauth_states");
		expect(st.used_at).toBeInstanceOf(Date);
		expect(await rows("SELECT id FROM sources")).toEqual([]);
	});

	it("stores nothing when Google refuses the code exchange", async () => {
		tokenEndpoint(400, {
			error: "invalid_grant",
			error_description: "Bad Request",
		});
		const { state } = await begin();
		const res = await callback({ code: CODE, state });
		expect(res.statusCode).toBe(502);
		expect(res.json().error.code).toBe("UPSTREAM_ERROR");
		expect(await rows("SELECT id FROM sources")).toEqual([]);
		expect(await rows("SELECT source_id FROM credentials")).toEqual([]);
	});

	it("refuses tokens that don't grant calendar read access", async () => {
		tokenEndpoint(200, {
			access_token: ACCESS,
			refresh_token: REFRESH,
			expires_in: 3599,
			scope: "openid",
			token_type: "Bearer",
		});
		const { state } = await begin();
		const res = await callback({ code: CODE, state });
		expect(res.statusCode).toBe(403);
		expect(await rows("SELECT id FROM sources")).toEqual([]);
	});

	it("reconnects the same source, replacing its tokens and clearing needs_reconnect", async () => {
		tokenEndpoint();
		const first = await begin();
		const id = (await callback({ code: CODE, state: first.state })).json().data
			.source_id;
		await db.pool.query(
			"UPDATE sources SET status = 'needs_reconnect', last_error = 'token revoked'",
		);

		tokenEndpoint(200, {
			access_token: "ya29.second",
			refresh_token: "1//second",
			expires_in: 3599,
			scope: SCOPE,
			token_type: "Bearer",
		});
		const second = await begin();
		const res = await callback({ code: CODE, state: second.state });
		expect(res.json().data.source_id).toBe(id);
		expect(await rows("SELECT id, status, last_error FROM sources")).toEqual([
			{ id, status: "new", last_error: null },
		]);
		const stored = JSON.parse(
			(await loadCredential(db.pool, cipher, "ws_a", id)) ?? "{}",
		);
		expect(stored.refresh_token).toBe("1//second");
	});

	it("answers 503 when the client secret isn't configured", async () => {
		const calls = tokenEndpoint();
		const { state } = await begin();
		const res = await callback({ code: CODE, state }, app({}));
		expect(res.statusCode).toBe(503);
		expect(calls).toHaveLength(0);
	});
});
