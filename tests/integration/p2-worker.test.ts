import { randomBytes } from "node:crypto";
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
import { main } from "../../src/cli.js";
import { createGithubConnector } from "../../src/connectors/github.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { listSyncableSources } from "../../src/db/system.js";
import { createHttpClient } from "../../src/http/client.js";
import { createLogger } from "../../src/log.js";
import { createBoss, enqueue, ensureQueues } from "../../src/queue/boss.js";
import { SCHEDULE_QUEUE } from "../../src/queue/jobs.js";
import { enqueueDueSyncs, startWorker, type Worker } from "../../src/worker.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureJson, useMockServer } from "../helpers/msw.js";

const ISSUES = "https://api.github.com/repos/octo/hub/issues";
const TOKEN = "github_pat_fixtureToken_0123456789";
const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const issues = fixtureJson<object[]>("github/issues-page1.json");
const silent = createLogger({ level: "silent" });

type Boss = ReturnType<typeof createBoss>;

describe("p2 worker, schedule and cli sync", () => {
	const server = useMockServer();
	let db: TestDb;
	let boss: Boss;
	let worker: Worker | undefined;

	const connectors = {
		github: createGithubConnector({
			request: createHttpClient({ sleep: async () => {} }),
		}),
	};

	async function addSource(
		id: string,
		ws: string,
		kind: string,
		status: string,
	) {
		await db.pool.query(
			"INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES ($1, $2, $3, $4, $5)",
			[id, ws, kind, status, { account: id, repos: ["octo/hub"] }],
		);
	}

	async function queued(queue: string) {
		return (await boss.findJobs<{ sourceId: string }>(queue, { queued: true }))
			.map((j) => j.data.sourceId)
			.sort();
	}

	async function status(id: string) {
		const { rows } = await db.pool.query(
			"SELECT status FROM sources WHERE id = $1",
			[id],
		);
		return rows[0]?.status;
	}

	beforeAll(async () => {
		db = await createTestDb("worker");
		await migrate(db.url, "up");
		boss = createBoss(db.url);
		await boss.start();
		await ensureQueues(boss);
	});

	afterAll(async () => {
		await boss?.stop({ graceful: false });
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		for (const q of ["sync.github", "sync.gcal", "sync.crawl"]) {
			await boss.deleteAllJobs(q);
		}
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A'), ('ws_b', 'B')",
		);
	});

	afterEach(async () => {
		await worker?.stop();
		worker = undefined;
	});

	describe("schedule", () => {
		it("enqueues one sync per source that can sync, across workspaces, skipping needs_reconnect", async () => {
			await addSource("src_new", "ws_a", "github", "new");
			await addSource("src_ok", "ws_b", "github", "healthy");
			await addSource("src_fail", "ws_a", "github", "failing");
			await addSource("src_stuck", "ws_a", "github", "syncing");
			await addSource("src_revoked", "ws_a", "github", "needs_reconnect");
			await addSource("src_cal", "ws_a", "gcal", "healthy");

			await enqueueDueSyncs(db.pool, boss, ["github"]);
			await enqueueDueSyncs(db.pool, boss, ["github"]);

			expect(await queued("sync.github")).toEqual([
				"src_fail",
				"src_new",
				"src_ok",
				"src_stuck",
			]);
			// No connector registered for gcal yet: nothing queued for it.
			expect(await queued("sync.gcal")).toEqual([]);
		});

		it("returns ids and states only from the cross-workspace query", async () => {
			await addSource("src_ok", "ws_b", "github", "healthy");
			expect(await listSyncableSources(db.pool, ["github"])).toEqual([
				{ id: "src_ok", workspaceId: "ws_b", kind: "github" },
			]);
		});

		it("registers a 15-minute cron when the worker starts", async () => {
			worker = await startWorker({
				pool: db.pool,
				boss,
				cipher,
				connectors,
				logger: silent,
			});
			const schedules = await boss.getSchedules(SCHEDULE_QUEUE);
			expect(schedules.map((s) => s.cron)).toEqual(["*/15 * * * *"]);
		});
	});

	describe("sync jobs", () => {
		beforeEach(async () => {
			await addSource("src_gh", "ws_a", "github", "new");
			await saveCredential(db.pool, cipher, "ws_a", "src_gh", TOKEN);
		});

		const start = async () => {
			worker = await startWorker({
				pool: db.pool,
				boss,
				cipher,
				connectors,
				logger: silent,
				pollingIntervalSeconds: 0.5,
			});
		};

		it("runs a queued sync to completion", async () => {
			server.use(http.get(ISSUES, () => HttpResponse.json(issues)));
			await start();
			await enqueue(boss, "sync.github", {
				sourceId: "src_gh",
				reason: "test",
			});
			await vi.waitFor(
				async () => expect(await status("src_gh")).toBe("healthy"),
				{
					timeout: 10_000,
				},
			);
			const { rows } = await db.pool.query(
				"SELECT count(*)::int AS n FROM items",
			);
			expect(rows[0].n).toBe(2);
		}, 15_000);

		it("re-queues a rate-limited sync for the reset time instead of failing", async () => {
			const reset = Math.floor(Date.now() / 1000) + 1800;
			server.use(
				http.get(
					ISSUES,
					() =>
						new HttpResponse(null, {
							status: 403,
							headers: {
								"x-ratelimit-remaining": "0",
								"x-ratelimit-reset": String(reset),
							},
						}),
				),
			);
			await start();
			const first = await enqueue(boss, "sync.github", {
				sourceId: "src_gh",
				reason: "test",
			});
			await vi.waitFor(
				async () => {
					const job = await boss.getJobById("sync.github", first ?? "");
					expect(job?.state).toBe("completed");
				},
				{ timeout: 10_000, interval: 250 },
			);
			const later = (
				await boss.findJobs("sync.github", { queued: true })
			).filter((j) => j.id !== first);
			expect(later).toHaveLength(1);
			const at = later[0]?.startAfter.getTime() ?? 0;
			expect(Math.abs(at - reset * 1000)).toBeLessThan(2_000);
			expect(await status("src_gh")).toBe("healthy");
		}, 15_000);

		it("completes a revoked-token sync without retrying and flags the source", async () => {
			let calls = 0;
			server.use(
				http.get(ISSUES, () => {
					calls++;
					return new HttpResponse(null, { status: 401 });
				}),
			);
			await start();
			await enqueue(boss, "sync.github", {
				sourceId: "src_gh",
				reason: "test",
			});
			await vi.waitFor(
				async () => expect(await status("src_gh")).toBe("needs_reconnect"),
				{
					timeout: 10_000,
				},
			);
			await new Promise((r) => setTimeout(r, 1_500));
			expect(calls).toBe(1);
			expect(await boss.findJobs("sync.github.dead")).toEqual([]);
		}, 15_000);

		it("skips a job whose source was deleted meanwhile", async () => {
			await start();
			const id = await enqueue(boss, "sync.github", {
				sourceId: "src_gone",
				reason: "test",
			});
			await vi.waitFor(
				async () => {
					const job = await boss.getJobById("sync.github", id ?? "");
					expect(job?.state).toBe("completed");
				},
				{ timeout: 10_000, interval: 250 },
			);
		}, 15_000);
	});

	describe("cli sync", () => {
		const env = () => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
		});

		beforeEach(async () => {
			await addSource("src_gh", "ws_a", "github", "new");
			await saveCredential(db.pool, cipher, "ws_a", "src_gh", TOKEN);
		});

		it("runs one sync now and reports counts and duration", async () => {
			server.use(http.get(ISSUES, () => HttpResponse.json(issues)));
			const out: string[] = [];
			expect(await main(["sync", "src_gh"], env(), (l) => out.push(l))).toBe(0);
			expect(out).toHaveLength(1);
			expect(out[0]).toMatch(
				/^synced src_gh: 2 created, 0 updated, 0 deleted in \d+ ms$/,
			);
		});

		it("reports a failure without the token and exits 1", async () => {
			server.use(
				http.get(ISSUES, () => new HttpResponse(null, { status: 401 })),
			);
			const out: string[] = [];
			expect(await main(["sync", "src_gh"], env(), (l) => out.push(l))).toBe(1);
			expect(out.join("")).toMatch(/sync failed: .*401/);
			expect(out.join("")).not.toContain(TOKEN);
		});

		it("reports an unknown source", async () => {
			const out: string[] = [];
			expect(await main(["sync", "src_nope"], env(), (l) => out.push(l))).toBe(
				1,
			);
			expect(out).toEqual(["source src_nope not found"]);
		});
	});
});
