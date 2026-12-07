import type pg from "pg";
import type { PgBoss } from "pg-boss";
import type { Connectors } from "./connectors/index.js";
import { runSync } from "./connectors/run.js";
import type { Cipher } from "./core/crypto.js";
import type { SourceKind } from "./db/repo.js";
import { findSource, listSyncableSources } from "./db/system.js";
import { RateLimited } from "./http/client.js";
import { startInboxProcessor } from "./inbox/processor.js";
import type { Logger } from "./log.js";
import { enqueue, ensureQueues, work } from "./queue/boss.js";
import {
	type JobPayloads,
	PermanentError,
	SCHEDULE_CRON,
	SCHEDULE_QUEUE,
} from "./queue/jobs.js";
import { publishToQueue, startOutboxRelay } from "./queue/outbox.js";

type SyncQueue = "sync.github" | "sync.gcal" | "sync.crawl";
const queueOf = (kind: SourceKind): SyncQueue => `sync.${kind}`;

// One job per source that can sync; the queue drops duplicates, so running
// this twice (or while a sync is in flight) never double-schedules a source.
export async function enqueueDueSyncs(
	pool: pg.Pool,
	boss: PgBoss,
	kinds: readonly SourceKind[],
): Promise<number> {
	let queued = 0;
	for (const source of await listSyncableSources(pool, kinds)) {
		const id = await enqueue(boss, queueOf(source.kind), {
			sourceId: source.id,
			reason: "schedule",
		});
		if (id) queued++;
	}
	return queued;
}

export interface Worker {
	stop(): Promise<void>;
}

export async function startWorker(options: {
	pool: pg.Pool;
	boss: PgBoss;
	cipher: Cipher;
	connectors: Connectors;
	logger: Logger;
	pollingIntervalSeconds?: number;
}): Promise<Worker> {
	const { pool, boss, cipher, connectors, logger } = options;
	const kinds = Object.keys(connectors) as SourceKind[];
	const workOptions = {
		localConcurrency: 2,
		...(options.pollingIntervalSeconds
			? { pollingIntervalSeconds: options.pollingIntervalSeconds }
			: {}),
	};
	await ensureQueues(boss);

	const workers: { queue: string; id: string }[] = [];
	for (const kind of kinds) {
		const queue = queueOf(kind);
		const handler = async (data: JobPayloads[SyncQueue]) => {
			const source = await findSource(pool, data.sourceId);
			// Deleted since the job was queued: nothing left to do.
			if (!source) return;
			const connector = connectors[source.kind];
			if (!connector) {
				throw new PermanentError(`no connector for ${source.kind}`, "failing");
			}
			const started = Date.now();
			try {
				const result = await runSync({
					pool,
					cipher,
					workspaceId: source.workspaceId,
					sourceId: source.id,
					connector,
					target: "target" in data ? data.target : undefined,
				});
				logger.info(
					{ sourceId: source.id, ...result, ms: Date.now() - started },
					"sync finished",
				);
			} catch (err) {
				// Waiting is the queue's job, not the worker's: re-queue for the
				// reset time and finish this job, so no worker sits idle.
				if (err instanceof RateLimited) {
					await enqueue(boss, queue, data, { startAfter: err.retryAt });
					logger.info(
						{ sourceId: source.id, retryAt: err.retryAt.toISOString() },
						"sync paused by rate limit",
					);
					return;
				}
				logger.warn(
					{ sourceId: source.id, error: (err as Error).name },
					"sync failed",
				);
				throw err;
			}
		};
		workers.push({ queue, id: await work(boss, queue, handler, workOptions) });
	}

	await boss.schedule(SCHEDULE_QUEUE, SCHEDULE_CRON);
	workers.push({
		queue: SCHEDULE_QUEUE,
		id: await boss.work(SCHEDULE_QUEUE, workOptions, async () => {
			const queued = await enqueueDueSyncs(pool, boss, kinds);
			logger.info({ queued }, "scheduled syncs");
		}),
	});

	const inbox = startInboxProcessor({
		pool,
		send: async (request) => {
			await enqueue(boss, "sync.github", request);
		},
		onError: (err) =>
			logger.error({ error: (err as Error).name }, "inbox processing failed"),
	});

	const relay = startOutboxRelay({
		pool,
		publish: publishToQueue(boss),
		onError: (err) =>
			logger.error({ error: (err as Error).name }, "outbox relay failed"),
	});
	logger.info({ kinds, cron: SCHEDULE_CRON }, "worker started");

	return {
		async stop() {
			await inbox.stop();
			await relay.stop();
			for (const w of workers) {
				await boss.offWork(w.queue, { id: w.id, wait: true });
			}
		},
	};
}
