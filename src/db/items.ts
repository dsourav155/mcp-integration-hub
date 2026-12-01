import { canonicalJson, sha256 } from "../core/hash.js";
import { newId } from "../core/ids.js";
import type { Queryable } from "./pool.js";

export const MAX_BATCH = 500;

export interface ItemInput {
	naturalKey: string;
	kind: string;
	title?: string | null;
	body?: string | null;
	url?: string | null;
	author?: string | null;
	occurredAt?: Date | null;
	updatedAt: Date;
	raw?: unknown;
	deletedAt?: Date | null;
}

export interface UpsertResult {
	created: number;
	updated: number;
	deleted: number;
}

type Change = keyof UpsertResult;

// Only what a reader sees counts as a change; provider timestamps and raw
// payloads can churn without creating change rows or outbox events.
function contentHash(item: ItemInput): Buffer {
	return sha256(
		canonicalJson({
			title: item.title ?? null,
			body: item.body ?? null,
			url: item.url ?? null,
			author: item.author ?? null,
			occurred_at: item.occurredAt ?? null,
			deleted: item.deletedAt != null,
		}),
	);
}

const UPSERT_SQL = `
INSERT INTO items (id, workspace_id, source_id, kind, natural_key, title, body, url, author,
                   occurred_at, updated_at, content_hash, raw, deleted_at)
SELECT u.id, $1, $2, u.kind, u.natural_key, u.title, u.body, u.url, u.author,
       u.occurred_at, u.updated_at, u.content_hash, u.raw, u.deleted_at
FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
            $10::timestamptz[], $11::timestamptz[], $12::bytea[], $13::jsonb[], $14::timestamptz[])
  AS u(id, kind, natural_key, title, body, url, author,
       occurred_at, updated_at, content_hash, raw, deleted_at)
ON CONFLICT (workspace_id, source_id, natural_key) DO UPDATE SET
  kind = excluded.kind, title = excluded.title, body = excluded.body, url = excluded.url,
  author = excluded.author, occurred_at = excluded.occurred_at, updated_at = excluded.updated_at,
  content_hash = excluded.content_hash, raw = excluded.raw, deleted_at = excluded.deleted_at
WHERE items.content_hash IS DISTINCT FROM excluded.content_hash
RETURNING id, (xmax = 0) AS inserted, deleted_at IS NOT NULL AS deleted`;

const CHANGES_SQL = `
WITH c AS (
  INSERT INTO item_changes (workspace_id, item_id, change)
  SELECT $1, u.item_id, u.change FROM unnest($2::text[], $3::text[]) AS u(item_id, change)
  RETURNING item_id, change
)
INSERT INTO outbox (workspace_id, topic, payload)
SELECT $1, 'item.changed', jsonb_build_object('item_id', item_id, 'change', change) FROM c`;

// Inserts new items, updates changed ones and skips unchanged ones, then
// records one change row and one outbox event per item that actually changed.
// Run it inside the caller's transaction so items, changes, outbox and the
// sync cursor commit together or not at all.
export async function upsertItems(
	tx: Queryable,
	workspaceId: string,
	sourceId: string,
	items: ItemInput[],
): Promise<UpsertResult> {
	if (items.length > MAX_BATCH) {
		throw new RangeError(`upsertItems takes at most ${MAX_BATCH} items`);
	}
	// One statement can't touch the same row twice: the last copy wins.
	const unique = [
		...new Map(items.map((i) => [i.naturalKey, i] as const)).values(),
	];
	const result: UpsertResult = { created: 0, updated: 0, deleted: 0 };
	if (unique.length === 0) return result;

	const { rows } = await tx.query<{
		id: string;
		inserted: boolean;
		deleted: boolean;
	}>(UPSERT_SQL, [
		workspaceId,
		sourceId,
		unique.map(() => newId()),
		unique.map((i) => i.kind),
		unique.map((i) => i.naturalKey),
		unique.map((i) => i.title ?? null),
		unique.map((i) => i.body ?? null),
		unique.map((i) => i.url ?? null),
		unique.map((i) => i.author ?? null),
		unique.map((i) => i.occurredAt ?? null),
		unique.map((i) => i.updatedAt),
		unique.map(contentHash),
		unique.map((i) => (i.raw === undefined ? null : JSON.stringify(i.raw))),
		unique.map((i) => i.deletedAt ?? null),
	]);
	if (rows.length === 0) return result;

	const changes: Change[] = rows.map((r) =>
		r.deleted ? "deleted" : r.inserted ? "created" : "updated",
	);
	for (const c of changes) result[c]++;
	await tx.query(CHANGES_SQL, [workspaceId, rows.map((r) => r.id), changes]);
	return result;
}
