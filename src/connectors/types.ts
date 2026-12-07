import type { ItemInput } from "../db/items.js";
import type { Source, SourceKind, WorkspaceRepo } from "../db/repo.js";

export interface SyncContext<Cursor> {
	source: Source;
	/** Where the last successful sync stopped; null on the first run. */
	cursor: Cursor | null;
	/** Decrypts the source's credential on demand, inside the sync only. */
	creds: () => Promise<string>;
	/** Replaces the stored credential, e.g. after an OAuth token refresh. */
	saveCreds: (plaintext: string) => Promise<void>;
	signal: AbortSignal;
	/** Sync only this part of the source (a webhook's repository), if set. */
	target?: string;
	/** Queries scoped to the source's workspace (e.g. crawl page state). */
	repo: WorkspaceRepo;
}

/** Stores one batch (≤ 500 items) and the cursor that follows it, atomically. */
export type Emit<Cursor> = (
	batch: ItemInput[],
	nextCursor: Cursor,
) => Promise<void>;

export interface Connector<Cursor> {
	kind: SourceKind;
	sync(ctx: SyncContext<Cursor>, emit: Emit<Cursor>): Promise<void>;
}
