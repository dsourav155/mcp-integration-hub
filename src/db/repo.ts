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
