import type { SourceSummary } from "../db/repo.js";

// What clients see of stored records, shared by the REST API and the MCP
// tools so both answer with the same shape.

export const sourceView = (s: SourceSummary) => ({
	id: s.id,
	kind: s.kind,
	status: s.status,
	last_error: s.lastError,
	last_synced_at: s.lastSyncedAt ? s.lastSyncedAt.toISOString() : null,
});
