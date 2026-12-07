import type { Queryable } from "./pool.js";

// Every action the audit log records. Rows hold ids and outcomes only, never
// secrets or content; the table is append-only (a trigger refuses UPDATE and
// DELETE).
export const AUDIT_ACTIONS = [
	"auth.failed",
	"credentials.rotated",
	"dead.replayed",
	"key.created",
	"key.revoked",
	"source.connected",
	"source.deleted",
	"source.needs_reconnect",
	"sync.requested",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
	workspaceId?: string | null;
	/** A key prefix, "owner" (the CLI), "system", or "unknown". */
	actor: string;
	action: AuditAction;
	/** An id: source, key prefix, job, route. Never content. */
	target?: string | null;
	result: string;
	requestId?: string | null;
}

// Pass the action's transaction as `db` so the row commits or rolls back with it.
export async function audit(db: Queryable, entry: AuditEntry): Promise<void> {
	await db.query(
		`INSERT INTO audit_log (workspace_id, actor, action, target, result, request_id)
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		[
			entry.workspaceId ?? null,
			entry.actor,
			entry.action,
			entry.target ?? null,
			entry.result,
			entry.requestId ?? null,
		],
	);
}
