import type pg from "pg";
import type { Cipher } from "../core/crypto.js";
import { loadCredential } from "../db/credentials.js";
import { type Purged, purgeSource } from "../db/purge.js";
import type { HttpRequest } from "../http/client.js";
import { revokeGoogleAccess } from "../oauth/google.js";

// Deletes a source and everything stored for it, then (for a calendar)
// revokes the Google grant, best effort. The credential is read first; one
// that can't be decrypted doesn't stop the delete. Null for an unknown id or
// another workspace's source.
export async function removeSource(
	deps: { pool: pg.Pool; cipher: Cipher; request: HttpRequest },
	workspaceId: string,
	sourceId: string,
	by?: { actor: string; requestId?: string },
): Promise<(Purged & { googleRevoked?: boolean }) | null> {
	const stored = await loadCredential(
		deps.pool,
		deps.cipher,
		workspaceId,
		sourceId,
	).catch(() => null);
	const purged = await purgeSource(deps.pool, workspaceId, sourceId, by);
	if (!purged) return null;
	if (purged.kind !== "gcal") return purged;
	const googleRevoked =
		stored !== null && (await revokeGoogleAccess(deps.request, stored));
	return { ...purged, googleRevoked };
}
