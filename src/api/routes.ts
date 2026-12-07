import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { Cipher } from "../core/crypto.js";
import { ApiError, parse } from "../core/errors.js";
import { audit } from "../db/audit.js";
import { forWorkspace, type SourceKind } from "../db/repo.js";
import type { HttpRequest } from "../http/client.js";
import { removeSource } from "../sources/remove.js";
import { requireScope } from "./auth.js";
import { decodeCursor, encodeCursor } from "./cursor.js";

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

const notFound = () => new ApiError("NOT_FOUND", "not found");

// Every handler works on the key's workspace only: another workspace's id is
// indistinguishable from one that doesn't exist.
export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
	const repo = (req: FastifyRequest) =>
		forWorkspace(deps.pool, req.auth?.workspaceId as string);

	app.get("/v1/sources", requireScope("read"), async (req, reply) => {
		const sources = await repo(req).listSourceSummaries();
		return reply.envelope(
			sources.map((s) => ({
				id: s.id,
				kind: s.kind,
				status: s.status,
				last_error: s.lastError,
				last_synced_at: s.lastSyncedAt,
			})),
		);
	});

	app.post("/v1/sources/:id/sync", requireScope("sync"), async (req, reply) => {
		const { id: sourceId } = parse(IdParams, req.params);
		if (!deps.enqueueSync) {
			throw new ApiError("UNAVAILABLE", "syncs can't be queued right now");
		}
		const source = await repo(req).getSource(sourceId);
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
		const jobId = await deps.enqueueSync({ id: source.id, kind: source.kind });
		await requested("ok");
		return reply.envelope({ job_id: jobId }, 202);
	});

	app.delete("/v1/sources/:id", requireScope("admin"), async (req, reply) => {
		const { id: sourceId } = parse(IdParams, req.params);
		const removed = await removeSource(
			deps,
			req.auth?.workspaceId as string,
			sourceId,
			{ actor: req.auth?.prefix ?? "unknown", requestId: req.id },
		);
		if (!removed) throw notFound();
		return reply.envelope({
			deleted: { items: removed.items, changes: removed.changes },
		});
	});

	app.get("/v1/items", requireScope("read"), async (req, reply) => {
		const q = parse(ItemsQuery, req.query);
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
				occurred_at: i.occurredAt,
				updated_at: i.updatedAt,
			})),
			next_cursor:
				page.more && page.last
					? encodeCursor(deps.cursorSecret, "items", {
							u: page.last.updatedAt,
							i: page.last.id,
						})
					: null,
		});
	});

	app.get("/v1/items/:id", requireScope("read"), async (req, reply) => {
		const { id: itemId } = parse(IdParams, req.params);
		const item = await repo(req).getItem(itemId);
		if (!item) throw notFound();
		return reply.envelope({
			id: item.id,
			source_id: item.sourceId,
			kind: item.kind,
			title: item.title,
			body: item.body,
			url: item.url,
			author: item.author,
			occurred_at: item.occurredAt,
			updated_at: item.updatedAt,
		});
	});

	app.get("/v1/search", requireScope("read"), async (req, reply) => {
		const q = parse(SearchQuery, req.query);
		const results = await repo(req).searchItems(q.q, q.limit);
		return reply.envelope({ results });
	});

	app.get("/v1/changes", requireScope("read"), async (req, reply) => {
		const q = parse(ChangesQuery, req.query);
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
				at: c.at,
			})),
			next_cursor:
				page.more && page.last
					? encodeCursor(deps.cursorSecret, "changes", {
							a: page.last.at,
							i: page.last.id,
						})
					: null,
		});
	});
}
