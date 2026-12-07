import { newId } from "../core/ids.js";
import type { Queryable } from "./pool.js";

export type SourceKind = "github" | "gcal" | "crawl";
export type SourceStatus =
	| "new"
	| "healthy"
	| "syncing"
	| "failing"
	| "needs_reconnect";

export interface Source {
	id: string;
	kind: SourceKind;
	status: SourceStatus;
	settings: Record<string, unknown>;
	lastError: string | null;
	createdAt: Date;
}

export interface Item {
	id: string;
	sourceId: string;
	kind: string;
	naturalKey: string;
	title: string | null;
	body: string | null;
	url: string | null;
	author: string | null;
	occurredAt: Date | null;
	updatedAt: Date;
}

export interface ListItemsOptions {
	sourceId?: string;
	kind?: string;
	limit?: number;
}

export interface SourceSummary {
	id: string;
	kind: SourceKind;
	status: SourceStatus;
	lastError: string | null;
	lastSyncedAt: Date | null;
}

export interface ItemSummary {
	id: string;
	sourceId: string;
	kind: string;
	title: string | null;
	url: string | null;
	author: string | null;
	occurredAt: Date | null;
	updatedAt: Date;
}

export interface SearchResult {
	id: string;
	title: string | null;
	url: string | null;
	snippet: string;
	rank: number;
}

export interface ChangeEntry {
	itemId: string;
	/** The item's current title (kept after a soft delete). */
	title: string | null;
	change: "created" | "updated" | "deleted";
	at: Date;
}

// What the crawler remembers about a page between fetches.
export interface CrawlPageState {
	etag: string | null;
	lastModified: string | null;
	contentHash: Buffer | null;
}

const SOURCE_COLUMNS = `id, kind, status, settings, last_error AS "lastError", created_at AS "createdAt"`;

const ITEM_COLUMNS = `id, source_id AS "sourceId", kind, natural_key AS "naturalKey", title, body, url, author,
	occurred_at AS "occurredAt", updated_at AS "updatedAt"`;

// Every query below filters on workspace_id = $1, so a handle for one
// workspace can never read another's rows. An id from another workspace
// returns null, exactly like an id that does not exist.
export function forWorkspace(db: Queryable, workspaceId: string) {
	return {
		async createSource(
			kind: SourceKind,
			settings: Record<string, unknown>,
		): Promise<string> {
			const id = newId();
			await db.query(
				"INSERT INTO sources (id, workspace_id, kind, settings) VALUES ($2, $1, $3, $4)",
				[workspaceId, id, kind, settings],
			);
			return id;
		},

		// lastError undefined keeps the current value; null clears it.
		async setSourceStatus(
			id: string,
			status: SourceStatus,
			lastError: string | null | undefined,
		): Promise<boolean> {
			const { rowCount } = await db.query(
				`UPDATE sources
				 SET status = $3, last_error = CASE WHEN $4::boolean THEN $5::text ELSE last_error END
				 WHERE workspace_id = $1 AND id = $2`,
				[workspaceId, id, status, lastError !== undefined, lastError ?? null],
			);
			return rowCount === 1;
		},

		async getCursor<C>(sourceId: string): Promise<C | null> {
			const { rows } = await db.query<{ cursor: C }>(
				`SELECT c.cursor FROM sync_cursors c JOIN sources s ON s.id = c.source_id
				 WHERE s.workspace_id = $1 AND c.source_id = $2`,
				[workspaceId, sourceId],
			);
			return rows[0]?.cursor ?? null;
		},

		async saveCursor(sourceId: string, cursor: unknown): Promise<void> {
			const { rowCount } = await db.query(
				`INSERT INTO sync_cursors (source_id, cursor)
				 SELECT id, $3 FROM sources WHERE workspace_id = $1 AND id = $2
				 ON CONFLICT (source_id) DO UPDATE SET cursor = excluded.cursor, updated_at = now()`,
				[workspaceId, sourceId, JSON.stringify(cursor)],
			);
			if (rowCount !== 1) throw new Error("source not found");
		},

		async getCrawlPage(
			sourceId: string,
			url: string,
		): Promise<CrawlPageState | null> {
			const { rows } = await db.query<CrawlPageState>(
				`SELECT p.etag, p.last_modified AS "lastModified", p.content_hash AS "contentHash"
				 FROM crawl_pages p JOIN sources s ON s.id = p.source_id
				 WHERE s.workspace_id = $1 AND p.source_id = $2 AND p.url = $3`,
				[workspaceId, sourceId, url],
			);
			return rows[0] ?? null;
		},

		async saveCrawlPage(
			sourceId: string,
			url: string,
			state: CrawlPageState,
		): Promise<void> {
			const { rowCount } = await db.query(
				`INSERT INTO crawl_pages (source_id, url, etag, last_modified, content_hash, last_fetched_at)
				 SELECT id, $3, $4, $5, $6, now() FROM sources WHERE workspace_id = $1 AND id = $2
				 ON CONFLICT (source_id, url) DO UPDATE SET etag = excluded.etag,
				   last_modified = excluded.last_modified, content_hash = excluded.content_hash,
				   last_fetched_at = excluded.last_fetched_at`,
				[
					workspaceId,
					sourceId,
					url,
					state.etag,
					state.lastModified,
					state.contentHash,
				],
			);
			if (rowCount !== 1) throw new Error("source not found");
		},

		// Sources with the time a sync last stored progress (its cursor).
		async listSourceSummaries(): Promise<SourceSummary[]> {
			const { rows } = await db.query<SourceSummary>(
				`SELECT s.id, s.kind, s.status, s.last_error AS "lastError",
				        c.updated_at AS "lastSyncedAt"
				 FROM sources s LEFT JOIN sync_cursors c ON c.source_id = s.id
				 WHERE s.workspace_id = $1
				 ORDER BY s.created_at, s.id`,
				[workspaceId],
			);
			return rows;
		},

		// One page of live items, newest first. The position is the last row's
		// updated_at as text with microseconds (a JS Date would drop them and
		// repeat or skip rows) and its id, which breaks ties.
		async listItemsPage(options: {
			sourceId?: string;
			kind?: string;
			after?: { updatedAt: string; id: string };
			limit: number;
		}): Promise<{
			items: ItemSummary[];
			last: { updatedAt: string; id: string } | null;
			more: boolean;
		}> {
			const { rows } = await db.query<ItemSummary & { position: string }>(
				`SELECT id, source_id AS "sourceId", kind, title, url, author,
				        occurred_at AS "occurredAt", updated_at AS "updatedAt",
				        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
				 FROM items
				 WHERE workspace_id = $1 AND deleted_at IS NULL
				   AND ($2::text IS NULL OR source_id = $2)
				   AND ($3::text IS NULL OR kind = $3)
				   AND ($4::timestamptz IS NULL
				        OR updated_at < $4::timestamptz
				        OR (updated_at = $4::timestamptz AND id > $5))
				 ORDER BY updated_at DESC, id
				 LIMIT $6`,
				[
					workspaceId,
					options.sourceId ?? null,
					options.kind ?? null,
					options.after?.updatedAt ?? null,
					options.after?.id ?? null,
					options.limit + 1,
				],
			);
			const more = rows.length > options.limit;
			const page = rows.slice(0, options.limit);
			const lastRow = page.at(-1);
			return {
				items: page.map(({ position: _p, ...item }) => item),
				last: lastRow ? { updatedAt: lastRow.position, id: lastRow.id } : null,
				more,
			};
		},

		// Full-text search over live items. Title words weigh more than body
		// words (see the tsv column), so title hits rank first. The snippet is
		// plain text with matches between « and ».
		async searchItems(query: string, limit: number): Promise<SearchResult[]> {
			const { rows } = await db.query<SearchResult>(
				`SELECT i.id, i.title, i.url,
				        ts_headline('english', concat_ws(' ', i.title, i.body), q,
				          'StartSel=«, StopSel=», MaxFragments=2, MaxWords=24, MinWords=8, FragmentDelimiter=" … "') AS snippet,
				        ts_rank_cd(i.tsv, q)::float8 AS rank
				 FROM items i, websearch_to_tsquery('english', $2) q
				 WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.tsv @@ q
				 ORDER BY rank DESC, i.updated_at DESC, i.id
				 LIMIT $3`,
				[workspaceId, query, limit],
			);
			return rows;
		},

		// The change log in the order it was written, from a point in time.
		// newestFirst reverses the order for "what changed lately" reads; it
		// can't be combined with a cursor, which only moves forward.
		async listChangesPage(options: {
			since?: string;
			after?: { at: string; id: string };
			limit: number;
			newestFirst?: boolean;
		}): Promise<{
			changes: ChangeEntry[];
			last: { at: string; id: string } | null;
			more: boolean;
		}> {
			if (options.newestFirst && options.after) {
				throw new RangeError("newestFirst can't be used with a cursor");
			}
			const order = options.newestFirst ? "c.at DESC, c.id DESC" : "c.at, c.id";
			const { rows } = await db.query<
				ChangeEntry & { position: string; cid: string }
			>(
				`SELECT c.id::text AS cid, c.item_id AS "itemId", i.title, c.change, c.at,
				        to_char(c.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
				 FROM item_changes c
				 LEFT JOIN items i ON i.id = c.item_id AND i.workspace_id = c.workspace_id
				 WHERE c.workspace_id = $1
				   AND ($2::timestamptz IS NULL OR c.at >= $2::timestamptz)
				   AND ($3::timestamptz IS NULL OR (c.at, c.id) > ($3::timestamptz, $4::bigint))
				 ORDER BY ${order}
				 LIMIT $5`,
				[
					workspaceId,
					options.since ?? null,
					options.after?.at ?? null,
					options.after?.id ?? null,
					options.limit + 1,
				],
			);
			const more = rows.length > options.limit;
			const page = rows.slice(0, options.limit);
			const lastRow = page.at(-1);
			return {
				changes: page.map(({ position: _p, cid: _c, ...c }) => c),
				last: lastRow ? { at: lastRow.position, id: lastRow.cid } : null,
				more,
			};
		},

		async listSources(): Promise<Source[]> {
			const { rows } = await db.query<Source>(
				`SELECT ${SOURCE_COLUMNS} FROM sources WHERE workspace_id = $1 ORDER BY created_at, id`,
				[workspaceId],
			);
			return rows;
		},

		async getSource(id: string): Promise<Source | null> {
			const { rows } = await db.query<Source>(
				`SELECT ${SOURCE_COLUMNS} FROM sources WHERE workspace_id = $1 AND id = $2`,
				[workspaceId, id],
			);
			return rows[0] ?? null;
		},

		async listItems(options: ListItemsOptions = {}): Promise<Item[]> {
			const { rows } = await db.query<Item>(
				`SELECT ${ITEM_COLUMNS} FROM items
				 WHERE workspace_id = $1 AND deleted_at IS NULL
				   AND ($2::text IS NULL OR source_id = $2)
				   AND ($3::text IS NULL OR kind = $3)
				 ORDER BY updated_at DESC, id
				 LIMIT $4`,
				[
					workspaceId,
					options.sourceId ?? null,
					options.kind ?? null,
					options.limit ?? 50,
				],
			);
			return rows;
		},

		async getItem(id: string): Promise<Item | null> {
			const { rows } = await db.query<Item>(
				`SELECT ${ITEM_COLUMNS} FROM items
				 WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
				[workspaceId, id],
			);
			return rows[0] ?? null;
		},
	};
}

export type WorkspaceRepo = ReturnType<typeof forWorkspace>;
