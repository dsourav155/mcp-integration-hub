// A job that throws this is completed, not retried: retrying a revoked token
// or a deleted repository only burns attempts. `status` is what the source
// becomes: needs_reconnect for auth problems, failing for anything else.
export class PermanentError extends Error {
	constructor(
		message: string,
		readonly status: "needs_reconnect" | "failing" = "needs_reconnect",
	) {
		super(message);
		this.name = "PermanentError";
	}
}

export interface JobPayloads {
	"sync.github": { sourceId: string; reason: string; target?: string };
	"sync.gcal": { sourceId: string; reason: string };
	"sync.crawl": { sourceId: string };
	"inbox.process": { inboxId: number };
}

export type QueueName = keyof JobPayloads;

// A running sync sends a heartbeat every 15 s. If its worker dies (kill -9,
// out of memory, a host restart) the heartbeats stop and the job is retried
// within about a minute, instead of staying locked until it expires.
const SYNC = {
	retryLimit: 5,
	retryDelay: 10,
	retryBackoff: true,
	heartbeatSeconds: 30,
} as const;

// Delays are in seconds. Payloads hold ids only, so a dead-lettered job
// never carries tokens or item content.
export const QUEUES = {
	"sync.github": { ...SYNC, expireInSeconds: 15 * 60 },
	"sync.gcal": { ...SYNC, expireInSeconds: 15 * 60 },
	"sync.crawl": { ...SYNC, expireInSeconds: 30 * 60 },
	"inbox.process": {
		retryLimit: 8,
		retryDelay: 5,
		retryBackoff: true,
		expireInSeconds: 5 * 60,
	},
} as const satisfies Record<QueueName, object>;

export const QUEUE_NAMES = Object.keys(QUEUES) as QueueName[];

// Item change events published by the outbox relay. Consumers must be
// idempotent by item_id: delivery is at-least-once.
export const EVENT_QUEUE = "events.item_changed";

// Fires every 15 minutes; its handler enqueues a sync for each source.
export const SCHEDULE_QUEUE = "sync.schedule";
export const SCHEDULE_CRON = "*/15 * * * *";

export function deadLetterOf(queue: string): string {
	return `${queue}.dead`;
}

// One queued and one active job per key: a source never syncs twice at once.
export function singletonKeyOf(data: JobPayloads[QueueName]): string {
	return "inboxId" in data ? String(data.inboxId) : data.sourceId;
}
