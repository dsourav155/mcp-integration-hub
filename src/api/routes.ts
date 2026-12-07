import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import { z } from "zod";
import type { Cipher } from "../core/crypto.js";
import { ApiError } from "../core/errors.js";
import { audit } from "../db/audit.js";
import { forWorkspace, type SourceKind } from "../db/repo.js";
import type { HttpRequest } from "../http/client.js";
import { removeSource } from "../sources/remove.js";
import { requireScope } from "./auth.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { envelope, timestamp } from "./schemas.js";

export interface RouteDeps {
	pool: pg.Pool;
	cipher: Cipher;
	request: HttpRequest;
	cursorSecret: Buffer;
	/** Queues a sync for the source; undefined when this process can't. */
	enqueueSync?: (source: {
		id: string;
		kind: SourceKind;
	}) => Promise<string | null>;
}

const id = z.string().min(1).max(64);
const IdParams = z.object({ id });
const ItemsQuery = z.object({
	source: id.optional(),
	kind: z.string().min(1).max(40).optional(),
	cursor: z.string().min(1).max(512).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(50),
});
const SearchQuery = z.object({
	q: z.string().trim().min(1).max(200),
	limit: z.coerce.number().int().min(1).max(50).default(20),
});
const ChangesQuery = z.object({
	since: z.iso.datetime({ offset: true }).optional(),
	cursor: z.string().min(1).max(512).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(100),
});

const Source = z.object({
	id: z.string(),
	kind: z.enum(["github", "gcal", "crawl"]),
	status: z.enum(["new", "healthy", "syncing", "failing", "needs_reconnect"]),
	last_error: z.string().nullable(),
	last_synced_at: timestamp.nullable(),
});
const ItemSummary = z.object({
	id: z.string(),
	source_id: z.string(),
	kind: z.string(),
	title: z.string().nullable(),
	url: z.string().nullable(),
	author: z.string().nullable(),
	occurred_at: timestamp.nullable(),
	updated_at: timestamp,
});
const Item = ItemSummary.extend({ body: z.string().nullable() });
const SearchResult = z.object({
	id: z.string(),
	title: z.string().nullable(),
	url: z.string().nullable(),
	snippet: z.string(),
	rank: z.number(),
});
const Change = z.object({
	item_id: z.string(),
	change: z.enum(["created", "updated", "deleted"]),
	at: timestamp,
});

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const notFound = () => new ApiError("NOT_FOUND", "not found");

// Every handler works on the key's workspace only: another workspace's id is
// indistinguishable from one that doesn't exist. Input is validated against
// the schemas before a handler runs.
export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
	const api = app.withTypeProvider<ZodTypeProvider>();
	const repo = (req: FastifyRequest) =>
		forWorkspace(deps.pool, req.auth?.workspaceId as string);

	api.get(
		"/v1/sources",
		{
			...requireScope("read"),
			schema: {
				summary: "List the workspace's sources",
				response: { 200: envelope(z.array(Source)) },
			},
		},
		async (req, reply) => {
			const sources = await repo(req).listSourceSummaries();
			return reply.envelope(
				sources.map((s) => ({
					id: s.id,
					kind: s.kind,
					status: s.status,
					last_error: s.lastError,
					last_synced_at: iso(s.lastSyncedAt),
				})),
			);
		},
	);

	api.post(
		"/v1/sources/:id/sync",
		{
			...requireScope("sync"),
			schema: {
				summary: "Queue a sync of one source",
				params: IdParams,
				response: {
					202: envelope(z.object({ job_id: z.string().nullable() })),
				},
			},
		},
		async (req, reply) => {
			if (!deps.enqueueSync) {
				throw new ApiError("UNAVAILABLE", "syncs can't be queued right now");
			}
			const source = await repo(req).getSource(req.params.id);
			if (!source) throw notFound();
			const requested = (result: string) =>
				audit(deps.pool, {
					workspaceId: req.auth?.workspaceId,
					actor: req.auth?.prefix ?? "unknown",
					action: "sync.requested",
					target: source.id,
					result,
					requestId: req.id,
				});
			if (source.status === "needs_reconnect") {
				await requested("refused");
				throw new ApiError(
					"CONFLICT",
					"the source needs to be reconnected first",
				);
			}
			const jobId = await deps.enqueueSync({
				id: source.id,
				kind: source.kind,
			});
			await requested("ok");
			return reply.envelope({ job_id: jobId }, 202);
		},
	);

	api.delete(
		"/v1/sources/:id",
		{
			...requireScope("admin"),
			schema: {
				summary: "Delete a source and everything stored for it",
				params: IdParams,
				response: {
					200: envelope(
						z.object({
							deleted: z.object({ items: z.number(), changes: z.number() }),
						}),
					),
				},
			},
		},
		async (req, reply) => {
			const removed = await removeSource(
				deps,
				req.auth?.workspaceId as string,
				req.params.id,
				{ actor: req.auth?.prefix ?? "unknown", requestId: req.id },
			);
			if (!removed) throw notFound();
			return reply.envelope({
				deleted: { items: removed.items, changes: removed.changes },
			});
		},
	);

	api.get(
		"/v1/items",
		{
			...requireScope("read"),
			schema: {
				summary: "List items, newest first",
				querystring: ItemsQuery,
				response: {
					200: envelope(
						z.object({
							items: z.array(ItemSummary),
							next_cursor: z.string().nullable(),
						}),
					),
				},
			},
		},
		async (req, reply) => {
			const q = req.query;
			const after = q.cursor
				? decodeCursor(deps.cursorSecret, "items", q.cursor)
				: undefined;
			const page = await repo(req).listItemsPage({
				sourceId: q.source,
				kind: q.kind,
				after: after
					? { updatedAt: after.u ?? "", id: after.i ?? "" }
					: undefined,
				limit: q.limit,
			});
			return reply.envelope({
				items: page.items.map((i) => ({
					id: i.id,
					source_id: i.sourceId,
					kind: i.kind,
					title: i.title,
					url: i.url,
					author: i.author,
					occurred_at: iso(i.occurredAt),
					updated_at: i.updatedAt.toISOString(),
				})),
				next_cursor:
					page.more && page.last
						? encodeCursor(deps.cursorSecret, "items", {
								u: page.last.updatedAt,
								i: page.last.id,
							})
						: null,
			});
		},
	);

	api.get(
		"/v1/items/:id",
		{
			...requireScope("read"),
			schema: {
				summary: "Get one item with its body",
				params: IdParams,
				response: { 200: envelope(Item) },
			},
		},
		async (req, reply) => {
			const item = await repo(req).getItem(req.params.id);
			if (!item) throw notFound();
			return reply.envelope({
				id: item.id,
				source_id: item.sourceId,
				kind: item.kind,
				title: item.title,
				body: item.body,
				url: item.url,
				author: item.author,
				occurred_at: iso(item.occurredAt),
				updated_at: item.updatedAt.toISOString(),
			});
		},
	);

	api.get(
		"/v1/search",
		{
			...requireScope("read"),
			schema: {
				summary: "Full-text search; title matches rank first",
				querystring: SearchQuery,
				response: {
					200: envelope(z.object({ results: z.array(SearchResult) })),
				},
			},
		},
		async (req, reply) => {
			const results = await repo(req).searchItems(req.query.q, req.query.limit);
			return reply.envelope({ results });
		},
	);

	api.get(
		"/v1/changes",
		{
			...requireScope("read"),
			schema: {
				summary: "The change log, oldest first",
				querystring: ChangesQuery,
				response: {
					200: envelope(
						z.object({
							changes: z.array(Change),
							next_cursor: z.string().nullable(),
						}),
					),
				},
			},
		},
		async (req, reply) => {
			const q = req.query;
			const after = q.cursor
				? decodeCursor(deps.cursorSecret, "changes", q.cursor)
				: undefined;
			const page = await repo(req).listChangesPage({
				since: q.since,
				after: after ? { at: after.a ?? "", id: after.i ?? "" } : undefined,
				limit: q.limit,
			});
			return reply.envelope({
				changes: page.changes.map((c) => ({
					item_id: c.itemId,
					change: c.change,
					at: c.at.toISOString(),
				})),
				next_cursor:
					page.more && page.last
						? encodeCursor(deps.cursorSecret, "changes", {
								a: page.last.at,
								i: page.last.id,
							})
						: null,
			});
		},
	);
}
