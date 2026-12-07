import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createBoss, ensureQueues } from "../../src/queue/boss.js";
import { QUEUES } from "../../src/queue/jobs.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

// A worker that dies mid-job (kill -9, out of memory, a host restart) never
// marks its job failed. The job sends heartbeats while it runs; once they
// stop, the queue's supervisor retries it. The chaos suite proves this end
// to end; here the settings that bound the wait are pinned.
describe("p8 a job whose worker died is retried within a minute", () => {
	let db: TestDb;
	let boss: ReturnType<typeof createBoss>;

	beforeAll(async () => {
		db = await createTestDb("worker_crash");
		await migrate(db.url, "up");
		boss = createBoss(db.url);
		await boss.start();
		await ensureQueues(boss);
	});

	afterAll(async () => {
		await boss?.stop({ graceful: false });
		await db?.drop();
	});

	it("sync jobs send heartbeats every few seconds while they run", async () => {
		for (const name of ["sync.github", "sync.gcal", "sync.crawl"] as const) {
			expect(QUEUES[name].heartbeatSeconds, name).toBe(30);
			expect(await boss.getQueue(name), name).toMatchObject({
				heartbeatSeconds: 30,
			});
		}
	});

	it("the supervisor looks for silent jobs often enough to retry them within a minute", async () => {
		const { rows } = await db.pool.query<{ config: Record<string, unknown> }>(
			"SELECT config FROM pgboss.instance WHERE stopped_on IS NULL",
		);
		expect(rows.length).toBeGreaterThan(0);
		for (const { config } of rows) {
			const pass = Math.max(
				Number(config.superviseIntervalSeconds),
				Number(config.monitorIntervalSeconds),
			);
			// Missed heartbeat window + one supervisor pass.
			expect(30 + pass).toBeLessThanOrEqual(60);
		}
	});
});
