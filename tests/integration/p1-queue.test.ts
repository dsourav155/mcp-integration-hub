import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { migrate } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import {
	createBoss,
	enqueue,
	ensureQueues,
	listDead,
	replayDead,
	work,
} from "../../src/queue/boss.js";
import { deadLetterOf, PermanentError, QUEUES } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

type Boss = ReturnType<typeof createBoss>;

// Real pg-boss on a real Postgres. Retry delays are set to 0 so the
// retry-then-dead-letter path runs in seconds; the production policy is
// checked separately against QUEUES.
describe("p1 Postgres job queue", () => {
	let db: TestDb;
	let boss: Boss;
	const FAST = { retryDelay: 0, retryBackoff: false };
	const POLL = { pollingIntervalSeconds: 0.5 };

	beforeAll(async () => {
		db = await createTestDb("queue");
		await migrate(db.url, "up");
		boss = createBoss(db.url);
		await boss.start();
		await ensureQueues(boss, FAST);
	});

	afterAll(async () => {
		await boss?.stop({ graceful: false });
		await db?.drop();
	});

	it("creates every queue with its policy and a dead-letter queue", async () => {
		for (const [name, policy] of Object.entries(QUEUES)) {
			const q = await boss.getQueue(name);
			expect(q).toMatchObject({
				retryLimit: policy.retryLimit,
				expireInSeconds: policy.expireInSeconds,
				deadLetter: `${name}.dead`,
				policy: "stately",
			});
			expect(await boss.getQueue(deadLetterOf(name))).not.toBeNull();
		}
		expect(QUEUES["sync.github"]).toMatchObject({
			retryLimit: 5,
			retryDelay: 10,
			retryBackoff: true,
		});
		expect(QUEUES["inbox.process"]).toMatchObject({
			retryLimit: 8,
			retryDelay: 5,
		});
	});

	it("applies a changed policy to queues that already exist", async () => {
		await ensureQueues(boss, { ...FAST, retryLimit: 2 });
		expect(await boss.getQueue("sync.github")).toMatchObject({
			retryLimit: 2,
		});
		await ensureQueues(boss, FAST);
		expect(await boss.getQueue("sync.github")).toMatchObject({
			retryLimit: 5,
		});
	});

	it("retries a failing job 5 times, then moves its ids to the dead-letter queue", async () => {
		let calls = 0;
		const worker = await work(
			boss,
			"sync.gcal",
			async () => {
				calls++;
				throw new Error("provider is down");
			},
			POLL,
		);
		const id = await enqueue(boss, "sync.gcal", {
			sourceId: "src_fail",
			reason: "manual",
		});
		await vi.waitFor(
			async () => {
				expect(await listDead(boss)).toHaveLength(1);
			},
			{ timeout: 20_000, interval: 250 },
		);
		await boss.offWork("sync.gcal", { id: worker, wait: true });

		expect(calls).toBe(6);
		const job = await boss.getJobById("sync.gcal", id ?? "");
		expect(job).toMatchObject({ state: "failed", retryCount: 5 });
		const [dead] = await listDead(boss);
		expect(dead).toMatchObject({
			queue: "sync.gcal.dead",
			data: { sourceId: "src_fail", reason: "manual" },
		});
	}, 30_000);

	it("replays a dead job into its original queue and audits it", async () => {
		const [dead] = await listDead(boss);
		let ran = 0;
		const worker = await work(
			boss,
			"sync.gcal",
			async () => {
				ran++;
			},
			POLL,
		);
		const pool = createPool(db.url);
		try {
			expect(await replayDead(boss, pool, dead?.id ?? "")).toBe(true);
			expect(await replayDead(boss, pool, dead?.id ?? "")).toBe(false);
		} finally {
			await pool.end();
		}
		await vi.waitFor(() => expect(ran).toBe(1), { timeout: 10_000 });
		await boss.offWork("sync.gcal", { id: worker, wait: true });
		expect(await listDead(boss)).toEqual([]);
		const { rows } = await db.pool.query(
			"SELECT actor, action, target, result FROM audit_log",
		);
		expect(rows).toEqual([
			{
				actor: "owner",
				action: "dead.replayed",
				target: dead?.id,
				result: "ok",
			},
		]);
	}, 20_000);

	it("does not retry a permanent error", async () => {
		let calls = 0;
		const worker = await work(
			boss,
			"sync.crawl",
			async () => {
				calls++;
				throw new PermanentError("needs_reconnect");
			},
			POLL,
		);
		const id = await enqueue(boss, "sync.crawl", { sourceId: "src_perm" });
		await vi.waitFor(
			async () => {
				const job = await boss.getJobById("sync.crawl", id ?? "");
				expect(job?.state).toBe("completed");
			},
			{ timeout: 10_000, interval: 250 },
		);
		await boss.offWork("sync.crawl", { id: worker, wait: true });
		expect(calls).toBe(1);
		const job = await boss.getJobById("sync.crawl", id ?? "");
		expect(job?.output).toEqual({ permanent: "needs_reconnect" });
		expect(await listDead(boss)).toEqual([]);
	}, 20_000);

	it("never runs two syncs of one source at the same time", async () => {
		const active = new Map<string, number>();
		let maxForOne = 0;
		let runs = 0;
		const worker = await work(
			boss,
			"sync.github",
			async (data) => {
				const n = (active.get(data.sourceId) ?? 0) + 1;
				active.set(data.sourceId, n);
				maxForOne = Math.max(maxForOne, n);
				await new Promise((r) => setTimeout(r, 400));
				active.set(data.sourceId, n - 1);
				runs++;
			},
			{ ...POLL, localConcurrency: 2 },
		);
		const first = await enqueue(boss, "sync.github", {
			sourceId: "src_1",
			reason: "cron",
		});
		await vi.waitFor(() => expect(active.get("src_1")).toBe(1), {
			timeout: 5_000,
		});
		const second = await enqueue(boss, "sync.github", {
			sourceId: "src_1",
			reason: "webhook",
		});
		const duplicate = await enqueue(boss, "sync.github", {
			sourceId: "src_1",
			reason: "webhook",
		});
		await vi.waitFor(() => expect(runs).toBe(2), { timeout: 10_000 });
		await boss.offWork("sync.github", { id: worker, wait: true });

		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(duplicate).toBeNull();
		expect(maxForOne).toBe(1);
	}, 20_000);

	describe("cli dead", () => {
		const env = () => ({
			DATABASE_URL: db.url,
			HUB_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
		});

		it("lists dead jobs by id and queue", async () => {
			await enqueue(boss, "inbox.process", { inboxId: 42 });
			const [job] = await boss.fetch("inbox.process");
			await boss.fail("inbox.process", job?.id ?? "");
			// retryDelay 0: drain the retries by hand without a worker.
			await vi.waitFor(
				async () => {
					const [retry] = await boss.fetch("inbox.process");
					if (retry) await boss.fail("inbox.process", retry.id);
					expect(await listDead(boss)).toHaveLength(1);
				},
				{ timeout: 15_000, interval: 50 },
			);
			const [dead] = await listDead(boss);
			const out: string[] = [];
			expect(await main(["dead", "list"], env(), (l) => out.push(l))).toBe(0);
			expect(out).toEqual([`${dead?.id}  inbox.process.dead  {"inboxId":42}`]);
		}, 20_000);

		it("replays by id and fails for an unknown id", async () => {
			const [dead] = await listDead(boss);
			const out: string[] = [];
			expect(
				await main(["dead", "replay", dead?.id ?? ""], env(), (l) =>
					out.push(l),
				),
			).toBe(0);
			expect(out).toEqual([`replayed ${dead?.id}`]);
			expect(
				await main(
					["dead", "replay", "00000000-0000-0000-0000-000000000000"],
					env(),
					(l) => out.push(l),
				),
			).toBe(1);
		});
	});
});
