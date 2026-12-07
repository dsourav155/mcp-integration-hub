import { PgBoss, type QueueOptions, type WorkOptions } from "pg-boss";
import { audit } from "../db/audit.js";
import type { Queryable } from "../db/pool.js";
import type { SourceKind } from "../db/repo.js";
import { jobsTotal } from "../obs/metrics.js";
import { traceJob } from "../obs/tracing.js";
import {
	deadLetterOf,
	EVENT_QUEUE,
	type JobPayloads,
	PermanentError,
	QUEUE_NAMES,
	QUEUES,
	type QueueName,
	SCHEDULE_QUEUE,
	singletonKeyOf,
} from "./jobs.js";

// sendOnly is for processes that only queue jobs (the MCP server): no
// maintenance or cron runs there, the worker process does that.
export function createBoss(
	databaseUrl: string,
	onError: (err: Error) => void = () => {},
	options: { sendOnly?: boolean } = {},
): PgBoss {
	const boss = new PgBoss({
		connectionString: databaseUrl,
		schema: "pgboss",
		// How often the supervisor retries jobs whose heartbeats stopped
		// (default 60 s); one cheap query per pass.
		superviseIntervalSeconds: 15,
		monitorIntervalSeconds: 15,
		...(options.sendOnly ? { supervise: false, schedule: false } : {}),
	});
	// pg-boss reports background failures as events; an unhandled 'error'
	// event would crash the process.
	boss.on("error", onError);
	return boss;
}

// createQueue leaves an existing queue untouched, so the policy is applied
// again with updateQueue: a change to QUEUES reaches queues that already exist.
// `overrides` exists for tests that need retries without waiting.
export async function ensureQueues(
	boss: PgBoss,
	overrides: Partial<QueueOptions> = {},
): Promise<void> {
	for (const name of QUEUE_NAMES) {
		const options = {
			...QUEUES[name],
			...overrides,
			deadLetter: deadLetterOf(name),
		};
		await boss.createQueue(deadLetterOf(name));
		await boss.createQueue(name, { ...options, policy: "stately" });
		await boss.updateQueue(name, options);
	}
	await boss.createQueue(EVENT_QUEUE);
	await boss.createQueue(SCHEDULE_QUEUE);
}

export function enqueue<Q extends QueueName>(
	boss: PgBoss,
	queue: Q,
	data: JobPayloads[Q],
	options: { startAfter?: Date } = {},
): Promise<string | null> {
	return boss.send(queue, data, {
		singletonKey: singletonKeyOf(data),
		startAfter: options.startAfter,
	});
}

// Queue depth and dead letters for metrics. A dead letter is a job waiting
// in the queue's dead-letter queue.
export function queueStats(boss: PgBoss) {
	return async () => {
		const names = QUEUE_NAMES.flatMap((q) => [q, deadLetterOf(q)]);
		const counts = new Map(
			(await boss.getQueues(names)).map((q) => [q.name, q.queuedCount]),
		);
		return QUEUE_NAMES.map((queue) => ({
			queue,
			queued: counts.get(queue) ?? 0,
			dead: counts.get(deadLetterOf(queue)) ?? 0,
		}));
	};
}

// Queues an on-demand sync of one source; `reason` says who asked.
export function syncEnqueuer(
	boss: PgBoss,
	reason: string,
): (source: { id: string; kind: SourceKind }) => Promise<string | null> {
	return (source) =>
		source.kind === "crawl"
			? enqueue(boss, "sync.crawl", { sourceId: source.id })
			: enqueue(boss, `sync.${source.kind}`, { sourceId: source.id, reason });
}

export function work<Q extends QueueName>(
	boss: PgBoss,
	queue: Q,
	handler: (data: JobPayloads[Q]) => Promise<void>,
	options: Omit<WorkOptions, "batchSize"> = {},
): Promise<string> {
	return boss.work<JobPayloads[Q]>(
		queue,
		{ ...options, batchSize: 1 },
		async ([job]) => {
			if (!job) return;
			const sourceId = (job.data as { sourceId?: unknown }).sourceId;
			return traceJob(
				{
					id: job.id,
					queue,
					sourceId: typeof sourceId === "string" ? sourceId : undefined,
				},
				async () => {
					try {
						await handler(job.data);
						jobsTotal.inc({ queue, state: "completed" });
					} catch (err) {
						if (err instanceof PermanentError) {
							jobsTotal.inc({ queue, state: "permanent" });
							return { permanent: err.message };
						}
						jobsTotal.inc({ queue, state: "failed" });
						throw err;
					}
				},
			);
		},
	);
}

export interface DeadJob {
	id: string;
	queue: string;
	data: object;
	createdOn: Date;
}

export async function listDead(boss: PgBoss): Promise<DeadJob[]> {
	const dead: DeadJob[] = [];
	for (const name of QUEUE_NAMES) {
		const queue = deadLetterOf(name);
		for (const job of await boss.findJobs<object>(queue, { queued: true })) {
			dead.push({
				id: job.id,
				queue,
				data: job.data,
				createdOn: job.createdOn,
			});
		}
	}
	return dead;
}

// Moves one dead job back to the queue it came from and writes an audit row.
export async function replayDead(
	boss: PgBoss,
	db: Queryable,
	id: string,
): Promise<boolean> {
	for (const name of QUEUE_NAMES) {
		if ((await boss.redrive(deadLetterOf(name), { ids: [id] })) === 1) {
			await audit(db, {
				actor: "owner",
				action: "dead.replayed",
				target: id,
				result: "ok",
			});
			return true;
		}
	}
	return false;
}
