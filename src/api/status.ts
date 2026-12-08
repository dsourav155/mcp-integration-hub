import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import pg from "pg";
import { z } from "zod";
import { ApiError } from "../core/errors.js";
import {
	type SourceStatusCount,
	sourceStatusSummary,
	type WebhookSummary,
	webhookSummary,
} from "../db/system.js";
import { VERSION } from "../index.js";
import { type QueueStat, readQueueStats } from "../obs/metrics.js";
import { publicRoute } from "./auth.js";
import { envelope } from "./schemas.js";

export interface StatusDeps {
	roles: readonly string[];
	/** The deployed commit, or "dev". */
	commit: string;
	/** Whether the job queue has started. */
	queueReady: () => boolean;
}

const READY_TIMEOUT_MS = 1000;
const SUMMARY_TTL_MS = 10_000;

// SELECT 1 on its own short-lived connection, bounded to about a second: a
// probe must answer quickly, and during an outage repeated probes must not
// tie up the connections the app itself needs.
async function databaseAnswers(pool: pg.Pool): Promise<boolean> {
	const connectionString = (pool as unknown as { options: pg.PoolConfig })
		.options.connectionString;
	const client = new pg.Client({
		connectionString,
		connectionTimeoutMillis: READY_TIMEOUT_MS,
		query_timeout: READY_TIMEOUT_MS,
	});
	client.on("error", () => {});
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			client
				.connect()
				.then(() => client.query("SELECT 1"))
				.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
			}),
		]);
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		client.end().catch(() => {});
	}
}

const STYLE =
	"body{font:15px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}" +
	"h1{font-size:1.4rem}table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}" +
	"th,td{text-align:left;padding:.3rem .6rem;border-bottom:1px solid #ddd}" +
	"td.n{text-align:right;font-variant-numeric:tabular-nums}.muted{color:#666}" +
	"@media (prefers-color-scheme:dark){body{background:#111;color:#eee}th,td{border-color:#333}.muted{color:#999}}";
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");
// Same-origin only, plus exactly this stylesheet; no scripts at all.
const PAGE_CSP = [
	"default-src 'self'",
	`style-src 'sha256-${STYLE_HASH}'`,
	"script-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const escapeHtml = (text: string) =>
	text.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] as string,
	);

function renderPage(
	deps: StatusDeps,
	sources: SourceStatusCount[],
	queues: QueueStat[],
	webhooks: WebhookSummary[],
	generatedAt: Date,
): string {
	const rows = (cells: string[][]) =>
		cells
			.map(
				(r) =>
					`<tr>${r.map((c, i) => `<td${i > 0 && /^\d+$/.test(c) ? ' class="n"' : ""}>${escapeHtml(c)}</td>`).join("")}</tr>`,
			)
			.join("");
	const sourceRows = sources.length
		? rows(
				sources.map((s) => [
					s.kind,
					s.status,
					String(s.count),
					s.lastSyncedAt ? s.lastSyncedAt.toISOString() : "never",
				]),
			)
		: '<tr><td colspan="4" class="muted">No sources yet</td></tr>';
	const queueRows = queues.length
		? rows(queues.map((q) => [q.queue, String(q.queued), String(q.dead)]))
		: '<tr><td colspan="3" class="muted">Not available</td></tr>';
	const webhookRows = webhooks.length
		? rows(
				webhooks.map((w) => [
					w.provider,
					String(w.waiting),
					String(w.failed),
					w.lastProcessedAt ? w.lastProcessedAt.toISOString() : "never",
				]),
			)
		: '<tr><td colspan="4" class="muted">No webhooks yet</td></tr>';
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>mcp-integration-hub status</title><style>${STYLE}</style></head>
<body><h1>mcp-integration-hub</h1>
<p>Version ${escapeHtml(VERSION)} · commit ${escapeHtml(deps.commit)} · roles ${escapeHtml(deps.roles.join(", ") || "none")}</p>
<h2>Sources</h2>
<table><thead><tr><th>Kind</th><th>Status</th><th>Count</th><th>Last synced</th></tr></thead><tbody>${sourceRows}</tbody></table>
<h2>Queues</h2>
<table><thead><tr><th>Queue</th><th>Waiting</th><th>Dead letters</th></tr></thead><tbody>${queueRows}</tbody></table>
<h2>Webhooks</h2>
<table><thead><tr><th>Provider</th><th>Waiting</th><th>Failed</th><th>Last processed</th></tr></thead><tbody>${webhookRows}</tbody></table>
<p class="muted">Generated ${escapeHtml(generatedAt.toISOString())}. Machine-readable: <a href="/health">/health</a>, <a href="/ready">/ready</a>.</p>
</body></html>`;
}

// Liveness, readiness and the status page. All public: they hold no
// workspace data, only counts, times and the build.
export function registerStatusRoutes(
	app: FastifyInstance,
	pool: pg.Pool,
	deps: StatusDeps,
): void {
	const api = app.withTypeProvider<ZodTypeProvider>();
	const startedAt = Date.now();

	api.get(
		"/health",
		{
			...publicRoute,
			schema: {
				summary: "Liveness: the process is up",
				response: {
					200: envelope(
						z.object({
							status: z.literal("ok"),
							version: z.string(),
							commit: z.string(),
							roles: z.array(z.string()),
							uptime_s: z.number(),
						}),
					),
				},
			},
		},
		async (_req, reply) =>
			reply.envelope({
				status: "ok",
				version: VERSION,
				commit: deps.commit,
				roles: [...deps.roles],
				uptime_s: Math.round((Date.now() - startedAt) / 1000),
			}),
	);

	api.get(
		"/ready",
		{
			...publicRoute,
			schema: {
				summary: "Readiness: the database answers and the queue is up",
				response: {
					200: envelope(
						z.object({
							ready: z.literal(true),
							database: z.literal("ok"),
							queue: z.literal("ok"),
						}),
					),
				},
			},
		},
		async (_req, reply) => {
			// The reason names the failing dependency only, never its error.
			if (!(await databaseAnswers(pool))) {
				throw new ApiError("UNAVAILABLE", "not ready: database");
			}
			if (!deps.queueReady()) {
				throw new ApiError("UNAVAILABLE", "not ready: queue");
			}
			return reply.envelope({ ready: true, database: "ok", queue: "ok" });
		},
	);

	let cached: { at: number; html: string } | undefined;
	api.get(
		"/",
		{
			...publicRoute,
			schema: {
				summary: "Status page (static HTML, no scripts)",
				response: { 200: z.string() },
			},
		},
		async (_req, reply) => {
			// Public, so the summary is cached briefly rather than queried per hit.
			if (!cached || Date.now() - cached.at > SUMMARY_TTL_MS) {
				const [sources, queues, webhooks] = await Promise.all([
					sourceStatusSummary(pool),
					readQueueStats().catch(() => []),
					webhookSummary(pool),
				]);
				cached = {
					at: Date.now(),
					html: renderPage(deps, sources, queues, webhooks, new Date()),
				};
			}
			return reply
				.header("content-security-policy", PAGE_CSP)
				.header("cache-control", "no-store")
				.type("text/html; charset=utf-8")
				.send(cached.html);
		},
	);
}
