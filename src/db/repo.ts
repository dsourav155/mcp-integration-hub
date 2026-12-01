import type { Queryable } from "./pool.js";

export interface Source {
	id: string;
	kind: string;
	status: string;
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

const SOURCE_COLUMNS = `id, kind, status, settings, last_error AS "lastError", created_at AS "createdAt"`;

const ITEM_COLUMNS = `id, source_id AS "sourceId", kind, natural_key AS "naturalKey", title, body, url, author,
	occurred_at AS "occurredAt", updated_at AS "updatedAt"`;

// Every query below filters on workspace_id = $1, so a handle for one
// workspace can never read another's rows. An id from another workspace
// returns null, exactly like an id that does not exist.
export function forWorkspace(db: Queryable, workspaceId: string) {
	return {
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
