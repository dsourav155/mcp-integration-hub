import type { ItemInput } from "../db/items.js";
import type { Source, SourceKind } from "../db/repo.js";

export interface SyncContext<Cursor> {
	source: Source;
	/** Where the last successful sync stopped; null on the first run. */
	cursor: Cursor | null;
	/** Decrypts the source's credential on demand, inside the sync only. */
	creds: () => Promise<string>;
	/** Replaces the stored credential, e.g. after an OAuth token refresh. */
	saveCreds: (plaintext: string) => Promise<void>;
	signal: AbortSignal;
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
