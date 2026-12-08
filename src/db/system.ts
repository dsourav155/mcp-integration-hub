import type { Queryable } from "./pool.js";
import type { SourceKind } from "./repo.js";

// The only queries that read across workspaces. They serve the scheduler and
// the job handler, which act for the system rather than for one tenant, and
// they return ids and states only, never content. Everything a tenant can
// reach goes through forWorkspace().

export interface SourceRef {
	id: string;
	workspaceId: string;
	kind: SourceKind;
}

// Every source that may sync now. Only needs_reconnect is left out: it waits
// for the owner. A source stuck in "syncing" after a crash is included; the
// queue's one-per-source rule stops it from running twice.
export async function listSyncableSources(
	db: Queryable,
	kinds: readonly SourceKind[],
): Promise<SourceRef[]> {
	const { rows } = await db.query<SourceRef>(
		`SELECT id, workspace_id AS "workspaceId", kind FROM sources
		 WHERE status <> 'needs_reconnect' AND kind = ANY($1::text[])
		 ORDER BY id`,
		[kinds],
	);
	return rows;
}

export async function findSource(
	db: Queryable,
	id: string,
): Promise<SourceRef | null> {
	const { rows } = await db.query<SourceRef>(
		`SELECT id, workspace_id AS "workspaceId", kind FROM sources WHERE id = $1`,
		[id],
	);
	return rows[0] ?? null;
}

// GitHub sources (any workspace) that watch a repository, for webhook
// routing. Repository names compare case-insensitively, as on GitHub.
// Sources waiting for a reconnect are left out.
export async function findGithubSourcesWatching(
	db: Queryable,
	repo: string,
): Promise<string[]> {
	const { rows } = await db.query<{ id: string }>(
		`SELECT id FROM sources
		 WHERE kind = 'github' AND status <> 'needs_reconnect'
		   AND EXISTS (
		     SELECT 1 FROM jsonb_array_elements_text(
		       CASE WHEN jsonb_typeof(settings->'repos') = 'array' THEN settings->'repos' ELSE '[]'::jsonb END
		     ) AS r(name)
		     WHERE lower(r.name) = lower($1))
		 ORDER BY id`,
		[repo],
	);
	return rows.map((r) => r.id);
}

export interface SourceStatusCount {
	kind: string;
	status: string;
	count: number;
	lastSyncedAt: Date | null;
}

// Counts per source kind and status across all workspaces, for the public
// status page: no ids, names or accounts.
export async function sourceStatusSummary(
	db: Queryable,
): Promise<SourceStatusCount[]> {
	const { rows } = await db.query<SourceStatusCount>(
		`SELECT s.kind, s.status, count(*)::int AS count,
		        max(c.updated_at) AS "lastSyncedAt"
		 FROM sources s LEFT JOIN sync_cursors c ON c.source_id = s.id
		 GROUP BY s.kind, s.status
		 ORDER BY s.kind, s.status`,
	);
	return rows;
}

export interface WebhookSummary {
	provider: string;
	waiting: number;
	failed: number;
	lastProcessedAt: Date | null;
}

// Webhook deliveries per provider for the public status page: counts and
// the last processed time only, never ids, payloads or errors.
export async function webhookSummary(db: Queryable): Promise<WebhookSummary[]> {
	const { rows } = await db.query<WebhookSummary>(
		`SELECT provider,
		        count(*) FILTER (WHERE processed_at IS NULL AND error IS NULL)::int AS waiting,
		        count(*) FILTER (WHERE error IS NOT NULL)::int AS failed,
		        max(processed_at) AS "lastProcessedAt"
		 FROM inbox GROUP BY provider ORDER BY provider`,
	);
	return rows;
}
