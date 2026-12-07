import type { Item, ItemSummary, SourceSummary } from "../db/repo.js";

// What clients see of stored records, shared by the REST API and the MCP
// tools so both answer with the same shape.

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const sourceView = (s: SourceSummary) => ({
	id: s.id,
	kind: s.kind,
	status: s.status,
	last_error: s.lastError,
	last_synced_at: iso(s.lastSyncedAt),
});

export const itemSummaryView = (i: ItemSummary) => ({
	id: i.id,
	source_id: i.sourceId,
	kind: i.kind,
	title: i.title,
	url: i.url,
	author: i.author,
	occurred_at: iso(i.occurredAt),
	updated_at: i.updatedAt.toISOString(),
});

export const itemView = (i: Item) => ({
	...itemSummaryView(i),
	body: i.body,
});
