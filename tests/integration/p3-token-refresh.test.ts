import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { HttpResponse, http } from "msw";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { runSync } from "../../src/connectors/run.js";
import type { Connector } from "../../src/connectors/types.js";
import { createCipher } from "../../src/core/crypto.js";
import { loadCredential, saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient } from "../../src/http/client.js";
import { createLogger } from "../../src/log.js";
import { createGoogleTokens } from "../../src/oauth/google.js";
import { createBoss, enqueue, ensureQueues } from "../../src/queue/boss.js";
import { PermanentError } from "../../src/queue/jobs.js";
import { startWorker, type Worker } from "../../src/worker.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { useMockServer } from "../helpers/msw.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CLIENT_ID = "fixture-client.apps.googleusercontent.com";
const CLIENT_SECRET = "fixture-client-secret-0123456789";
const OLD_ACCESS = "ya29.oldAccessToken_0123456789";
const NEW_ACCESS = "ya29.newAccessToken_0123456789";
const REFRESH = "1//fixtureRefreshToken_0123456789";
const NOW = Date.parse("2026-12-01T12:00:00Z");

describe("p3 Google token refresh and revoked consent", () => {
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
	const accessToken = createGoogleTokens({
		request: createHttpClient({ sleep: async () => {}, logger }),
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		now: () => NOW,
		logger,
	});

	// A stand-in calendar connector: asks for an access token and records it.
	const used: string[] = [];
	const connector: Connector<unknown> = {
		kind: "gcal",
		async sync(ctx, emit) {
			used.push(await accessToken(ctx));
			await emit([], {});
		},
	};
	const sync = () =>
		runSync({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_cal",
			connector,
		});

	async function storeTokens(expiresInMs: number) {
		await saveCredential(
			db.pool,
			cipher,
			"ws_a",
			"src_cal",
			JSON.stringify({
				access_token: OLD_ACCESS,
				refresh_token: REFRESH,
				expires_at: new Date(NOW + expiresInMs).toISOString(),
			}),
		);
	}

	async function stored() {
		return JSON.parse(
			(await loadCredential(db.pool, cipher, "ws_a", "src_cal")) ?? "{}",
		);
	}

	function tokenEndpoint(status = 200, body: Record<string, unknown> = {}) {
		const calls: Record<string, string>[] = [];
		server.use(
			http.post(TOKEN_URL, async ({ request }) => {
				calls.push(
					Object.fromEntries(new URLSearchParams(await request.text())),
				);
				return HttpResponse.json(
					status === 200
						? {
								access_token: NEW_ACCESS,
								expires_in: 3599,
								scope: "https://www.googleapis.com/auth/calendar.readonly",
								token_type: "Bearer",
								...body,
							}
						: body,
					{ status },
				);
			}),
		);
		return calls;
	}

	async function auditCount() {
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM audit_log WHERE action = 'source.needs_reconnect' AND target = 'src_cal'",
		);
		return rows[0].n as number;
	}

	beforeAll(async () => {
		db = await createTestDb("gtoken");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		used.length = 0;
		logLines.length = 0;
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, settings)
			 VALUES ('src_cal', 'ws_a', 'gcal', '{"account":"primary"}')`,
		);
	});

	it("uses the stored access token while it has more than 60 s left", async () => {
		const calls = tokenEndpoint();
		await storeTokens(61_000);
		await sync();
		expect(used).toEqual([OLD_ACCESS]);
		expect(calls).toHaveLength(0);
	});

	it("refreshes 60 s before expiry and stores the new access token", async () => {
		const calls = tokenEndpoint();
		await storeTokens(60_000);
		await sync();
		expect(used).toEqual([NEW_ACCESS]);
		expect(calls).toEqual([
			{
				grant_type: "refresh_token",
				refresh_token: REFRESH,
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
			},
		]);
		expect(await stored()).toEqual({
			access_token: NEW_ACCESS,
			refresh_token: REFRESH,
			expires_at: new Date(NOW + 3_599_000).toISOString(),
		});
	});

	it("keeps a rotated refresh token when Google sends one", async () => {
		tokenEndpoint(200, { refresh_token: "1//rotated" });
		await storeTokens(-1_000);
		await sync();
		expect((await stored()).refresh_token).toBe("1//rotated");
	});

	it("marks revoked consent (invalid_grant) needs_reconnect and audits it once", async () => {
		const calls = tokenEndpoint(400, {
			error: "invalid_grant",
			error_description: "Token has been expired or revoked.",
		});
		await storeTokens(-1_000);

		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PermanentError);
		expect((err as PermanentError).status).toBe("needs_reconnect");
		const { rows } = await db.pool.query(
			"SELECT status, last_error FROM sources WHERE id = 'src_cal'",
		);
		expect(rows[0].status).toBe("needs_reconnect");
		expect(rows[0].last_error).toMatch(/reconnect/i);
		expect(calls).toHaveLength(1);
		expect(await auditCount()).toBe(1);

		// Trying again (e.g. a manual sync) doesn't audit the same revocation twice.
		await sync().catch(() => {});
		expect(await auditCount()).toBe(1);

		const seen = rows[0].last_error + logLines.join("");
		for (const secret of [REFRESH, OLD_ACCESS, CLIENT_SECRET]) {
			expect(seen).not.toContain(secret);
		}
	});

	it("treats a rejected client (invalid_client) as a permanent failure, not a reconnect", async () => {
		tokenEndpoint(401, { error: "invalid_client" });
		await storeTokens(-1_000);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PermanentError);
		expect((err as PermanentError).status).toBe("failing");
		expect(await auditCount()).toBe(0);
	});

	it("leaves a Google outage retryable", async () => {
		const calls = tokenEndpoint(503, { error: "backend_error" });
		await storeTokens(-1_000);
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(PermanentError);
		expect(calls).toHaveLength(3);
		const { rows } = await db.pool.query(
			"SELECT status FROM sources WHERE id = 'src_cal'",
		);
		expect(rows[0].status).toBe("failing");
	});

	it("asks for a reconnect when the stored credential isn't a Google token set", async () => {
		await saveCredential(db.pool, cipher, "ws_a", "src_cal", "not json");
		const err = await sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PermanentError);
		expect((err as PermanentError).status).toBe("needs_reconnect");
	});

	describe("in the worker", () => {
		let boss: ReturnType<typeof createBoss>;
		let worker: Worker | undefined;

		beforeAll(async () => {
			boss = createBoss(db.url);
			await boss.start();
			await ensureQueues(boss);
		});

		afterEach(async () => {
			await worker?.stop();
			worker = undefined;
		});

		afterAll(async () => {
			await boss?.stop({ graceful: false });
		});

		it("stops after a revoked refresh: no retries, one audit row, nothing dead-lettered", async () => {
			const calls = tokenEndpoint(400, { error: "invalid_grant" });
			await storeTokens(-1_000);
			worker = await startWorker({
				pool: db.pool,
				boss,
				cipher,
				connectors: { gcal: connector },
				logger,
				pollingIntervalSeconds: 0.5,
			});
			const id = await enqueue(boss, "sync.gcal", {
				sourceId: "src_cal",
				reason: "test",
			});
			await vi.waitFor(
				async () => {
					const job = await boss.getJobById("sync.gcal", id ?? "");
					expect(job?.state).toBe("completed");
				},
				{ timeout: 10_000, interval: 250 },
			);
			await new Promise((r) => setTimeout(r, 1_500));
			expect(calls).toHaveLength(1);
			expect(await auditCount()).toBe(1);
			expect(await boss.findJobs("sync.gcal.dead")).toEqual([]);
		}, 15_000);
	});
});
