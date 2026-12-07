import {
	Counter,
	collectDefaultMetrics,
	Gauge,
	Histogram,
	Registry,
} from "prom-client";

// Every label here takes values from a small, fixed set (route patterns,
// source kinds, queue names, status codes, known hosts), never ids, names,
// accounts or URLs: each distinct value is a separate time series, and
// metrics are readable by anyone who can scrape them.

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "hub_" });

export const httpServerDuration = new Histogram({
	name: "hub_http_server_duration_seconds",
	help: "API request duration by route pattern and status code.",
	labelNames: ["route", "status"] as const,
	buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
	registers: [registry],
});

export const syncDuration = new Histogram({
	name: "hub_sync_duration_seconds",
	help: "Sync duration by source kind and result (ok, rate_limited, error).",
	labelNames: ["kind", "result"] as const,
	buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
	registers: [registry],
});

export const itemsUpserted = new Counter({
	name: "hub_items_upserted_total",
	help: "Items stored by syncs, by source kind and change (created, updated, deleted).",
	labelNames: ["kind", "change"] as const,
	registers: [registry],
});

export const jobsTotal = new Counter({
	name: "hub_jobs_total",
	help: "Finished queue jobs by queue and state (completed, permanent, failed).",
	labelNames: ["queue", "state"] as const,
	registers: [registry],
});

export const providerRateLimited = new Counter({
	name: "hub_provider_rate_limited_total",
	help: "Syncs paused because a provider rate-limited us.",
	labelNames: ["provider"] as const,
	registers: [registry],
});

export const httpRequests = new Counter({
	name: "hub_http_requests_total",
	help: "Outgoing HTTP requests by host (known hosts only, else 'other') and status ('error' if none).",
	labelNames: ["host", "status"] as const,
	registers: [registry],
});

export interface QueueStat {
	queue: string;
	queued: number;
	dead: number;
}

let queueStats: (() => Promise<QueueStat[]>) | undefined;

/** Where queue depth and dead letters come from; read at scrape time. */
export function setQueueStats(
	source: (() => Promise<QueueStat[]>) | undefined,
) {
	queueStats = source;
}

let lastStats: Promise<QueueStat[]> | undefined;
// Both gauges read the same snapshot per scrape.
const snapshot = () => {
	lastStats ??= (queueStats?.() ?? Promise.resolve([])).finally(() => {
		setTimeout(() => {
			lastStats = undefined;
		}, 0);
	});
	return lastStats;
};

/** The current queue stats (shared with the scrape in progress, if any). */
export const readQueueStats = (): Promise<QueueStat[]> => snapshot();

export const queueDepth = new Gauge({
	name: "hub_queue_depth",
	help: "Jobs waiting in each queue.",
	labelNames: ["queue"] as const,
	registers: [registry],
	async collect() {
		this.reset();
		for (const s of await snapshot()) this.set({ queue: s.queue }, s.queued);
	},
});

export const deadLetters = new Gauge({
	name: "hub_dead_letters",
	help: "Jobs in each queue's dead-letter queue (failed every retry).",
	labelNames: ["queue"] as const,
	registers: [registry],
	async collect() {
		this.reset();
		for (const s of await snapshot()) this.set({ queue: s.queue }, s.dead);
	},
});

const knownHosts = new Set([
	"api.github.com",
	"oauth2.googleapis.com",
	"www.googleapis.com",
	"accounts.google.com",
]);

/** Adds hosts (e.g. the crawl allow-list) that may appear as labels. */
export function addKnownHosts(hosts: Iterable<string>): void {
	for (const host of hosts) knownHosts.add(host.toLowerCase());
}

export function hostLabel(url: URL | string): string {
	try {
		const host = (typeof url === "string" ? new URL(url) : url).hostname;
		return knownHosts.has(host.toLowerCase()) ? host.toLowerCase() : "other";
	} catch {
		return "other";
	}
}

export function countRequest(
	url: URL | string,
	status: number | "error",
): void {
	httpRequests.inc({ host: hostLabel(url), status: String(status) });
}

const PROVIDER = { github: "github", gcal: "google", crawl: "crawl" } as const;

/** Times one sync; call the returned function with its outcome. */
export function startSyncTimer(kind: keyof typeof PROVIDER) {
	const end = syncDuration.startTimer({ kind });
	return (
		outcome:
			| { result: "ok"; created: number; updated: number; deleted: number }
			| { result: "rate_limited" | "error" },
	) => {
		end({ result: outcome.result });
		if (outcome.result === "ok") {
			itemsUpserted.inc({ kind, change: "created" }, outcome.created);
			itemsUpserted.inc({ kind, change: "updated" }, outcome.updated);
			itemsUpserted.inc({ kind, change: "deleted" }, outcome.deleted);
		} else if (outcome.result === "rate_limited") {
			providerRateLimited.inc({ provider: PROVIDER[kind] });
		}
	};
}
