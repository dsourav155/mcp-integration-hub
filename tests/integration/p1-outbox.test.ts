import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createBoss, ensureQueues } from "../../src/queue/boss.js";
import { EVENT_QUEUE } from "../../src/queue/jobs.js";
import {
	type OutboxEvent,
	publishToQueue,
	relayOnce,
	startOutboxRelay,
} from "../../src/queue/outbox.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

describe("p1 transactional outbox relay", () => {
	let db: TestDb;

	async function addEvents(n: number) {
		await db.pool.query(
			`INSERT INTO outbox (workspace_id, topic, payload)
			 SELECT 'ws_a', 'item.changed', jsonb_build_object('item_id', 'it_' || g, 'change', 'created')
			 FROM generate_series(1, $1) g`,
			[n],
		);
	}

	async function undelivered(): Promise<number> {
		const { rows } = await db.pool.query<{ n: number }>(
			"SELECT count(*)::int AS n FROM outbox WHERE delivered_at IS NULL",
		);
		return rows[0]?.n ?? -1;
	}

	beforeAll(async () => {
		db = await createTestDb("outbox");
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
	});

	it("publishes pending events in order and marks them delivered", async () => {
		await addEvents(3);
		const seen: OutboxEvent[] = [];
		expect(await relayOnce(db.pool, async (e) => void seen.push(e))).toBe(3);
		expect(seen.map((e) => e.payload)).toEqual([
			{ item_id: "it_1", change: "created" },
			{ item_id: "it_2", change: "created" },
			{ item_id: "it_3", change: "created" },
		]);
		expect(seen[0]).toMatchObject({
			workspaceId: "ws_a",
			topic: "item.changed",
		});
		expect(await undelivered()).toBe(0);
		expect(await relayOnce(db.pool, async () => {})).toBe(0);
	});

	it("takes at most one batch per call", async () => {
		await addEvents(250);
		expect(await relayOnce(db.pool, async () => {})).toBe(100);
		expect(await undelivered()).toBe(150);
	});

	it("delivers each row exactly once with two relays running in parallel", async () => {
		await addEvents(1_000);
		const published = new Map<string, number>();
		const perRelay: [number, number] = [0, 0];
		const relay = async (n: 0 | 1) => {
			for (;;) {
				const count = await relayOnce(db.pool, async (e) => {
					published.set(e.id, (published.get(e.id) ?? 0) + 1);
					await new Promise((r) => setTimeout(r, 1));
				});
				if (count === 0) return;
				perRelay[n] += count;
			}
		};
		await Promise.all([relay(0), relay(1)]);

		expect(published.size).toBe(1_000);
		expect([...published.values()].every((c) => c === 1)).toBe(true);
		expect(perRelay[0]).toBeGreaterThan(0);
		expect(perRelay[1]).toBeGreaterThan(0);
		expect(await undelivered()).toBe(0);
	}, 30_000);

	it("redelivers the whole batch when the relay crashes before commit", async () => {
		await addEvents(5);
		const published: string[] = [];
		await expect(
			relayOnce(db.pool, async (e) => {
				if (published.length === 2) throw new Error("crash mid-batch");
				published.push(e.id);
			}),
		).rejects.toThrow("crash mid-batch");
		expect(await undelivered()).toBe(5);

		expect(
			await relayOnce(db.pool, async (e) => void published.push(e.id)),
		).toBe(5);
		// At-least-once: the first two were published twice.
		expect(published).toHaveLength(7);
		expect(new Set(published).size).toBe(5);
		expect(await undelivered()).toBe(0);
	});

	it("runs as a loop that publishes to the event queue and survives errors", async () => {
		const boss = createBoss(db.url);
		await boss.start();
		await ensureQueues(boss);
		let failures = 0;
		const errors: unknown[] = [];
		const publish = publishToQueue(boss);
		const relay = startOutboxRelay({
			pool: db.pool,
			publish: async (e) => {
				if (failures++ === 0) throw new Error("queue briefly down");
				await publish(e);
			},
			intervalMs: 50,
			onError: (err) => errors.push(err),
		});
		try {
			await addEvents(2);
			await vi.waitFor(async () => expect(await undelivered()).toBe(0), {
				timeout: 5_000,
			});
		} finally {
			await relay.stop();
		}
		expect(errors).toHaveLength(1);
		const jobs = await boss.findJobs(EVENT_QUEUE);
		expect(jobs.map((j) => j.data)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					workspaceId: "ws_a",
					item_id: "it_1",
					change: "created",
				}),
				expect.objectContaining({ item_id: "it_2" }),
			]),
		);
		expect(jobs).toHaveLength(2);
		await boss.stop({ graceful: false });
	}, 15_000);
});
