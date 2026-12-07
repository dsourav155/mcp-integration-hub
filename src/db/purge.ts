import type pg from "pg";
import { audit } from "./audit.js";
import type { SourceKind } from "./repo.js";

export interface Purged {
	kind: SourceKind;
	items: number;
	changes: number;
}

// Deletes a source and everything stored for it in one transaction: its
// outbox events, then the source row, which cascades to items, change rows,
// cursor, credential and crawl pages. Returns null for an unknown id or one
// in another workspace.
export async function purgeSource(
	pool: pg.Pool,
	workspaceId: string,
	sourceId: string,
	by: { actor: string; requestId?: string } = { actor: "owner" },
): Promise<Purged | null> {
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const { rows } = await tx.query<Purged>(
			`SELECT s.kind,
			        (SELECT count(*)::int FROM items i WHERE i.source_id = s.id) AS items,
			        (SELECT count(*)::int FROM item_changes c JOIN items i ON i.id = c.item_id
			          WHERE i.source_id = s.id) AS changes
			 FROM sources s WHERE s.workspace_id = $1 AND s.id = $2
			 FOR UPDATE OF s`,
			[workspaceId, sourceId],
		);
		const purged = rows[0];
		if (!purged) {
			await tx.query("ROLLBACK");
			return null;
		}
		await tx.query(
			`DELETE FROM outbox WHERE workspace_id = $1 AND payload->>'item_id' IN
			   (SELECT id FROM items WHERE workspace_id = $1 AND source_id = $2)`,
			[workspaceId, sourceId],
		);
		await tx.query("DELETE FROM sources WHERE workspace_id = $1 AND id = $2", [
			workspaceId,
			sourceId,
		]);
		await audit(tx, {
			workspaceId,
			actor: by.actor,
			action: "source.deleted",
			target: sourceId,
			result: "ok",
			requestId: by.requestId,
		});
		await tx.query("COMMIT");
		return purged;
	} catch (err) {
		await tx.query("ROLLBACK");
		throw err;
	} finally {
		tx.release();
	}
}
