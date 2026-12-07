import type pg from "pg";
import { type Cipher, DecryptError } from "../core/crypto.js";
import { audit } from "../db/audit.js";
import { loadCredential, saveCredential } from "../db/credentials.js";
import { type UpsertResult, upsertItems } from "../db/items.js";
import { forWorkspace } from "../db/repo.js";
import { RateLimited } from "../http/client.js";
import { startSyncTimer } from "../obs/metrics.js";
import { PermanentError } from "../queue/jobs.js";
import type { Connector } from "./types.js";

const MAX_ERROR_CHARS = 300;
// Known token formats; anything after "Bearer"; and a long credential-shaped
// word after "token" (but not English like "token revoked").
const REDACTIONS: [RegExp, string][] = [
	[
		/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})/g,
		"[redacted]",
	],
	[/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]"],
	[/\btoken([=:\s]+)[A-Za-z0-9._~+/-]{20,}/gi, "token$1[redacted]"],
];

// What gets stored in sources.last_error and shown to users: the message
// only, with any credential handed out during this sync and anything shaped
// like a token removed, cut to 300 characters.
export function safeErrorMessage(err: unknown, secrets: string[]): string {
	let message = err instanceof Error ? err.message : String(err);
	for (const secret of secrets)
		message = message.split(secret).join("[redacted]");
	for (const [pattern, replacement] of REDACTIONS) {
		message = message.replace(pattern, replacement);
	}
	return message.length > MAX_ERROR_CHARS
		? `${message.slice(0, MAX_ERROR_CHARS - 1)}…`
		: message;
}

export async function runSync<Cursor>(options: {
	pool: pg.Pool;
	cipher: Cipher;
	workspaceId: string;
	sourceId: string;
	connector: Connector<Cursor>;
	signal?: AbortSignal;
	target?: string;
}): Promise<UpsertResult> {
	const { pool, cipher, workspaceId, sourceId, connector } = options;
	const repo = forWorkspace(pool, workspaceId);
	const source = await repo.getSource(sourceId);
	if (!source) throw new PermanentError("source not found", "failing");

	const handedOut: string[] = [];
	const total: UpsertResult = { created: 0, updated: 0, deleted: 0 };

	const creds = async () => {
		let token: string | null;
		try {
			token = await loadCredential(pool, cipher, workspaceId, sourceId);
		} catch (err) {
			if (err instanceof DecryptError) {
				throw new PermanentError("stored credential could not be decrypted");
			}
			throw err;
		}
		if (token === null) throw new PermanentError("no credential stored");
		handedOut.push(token);
		return token;
	};
	const saveCreds = async (plaintext: string) => {
		handedOut.push(plaintext);
		await saveCredential(pool, cipher, workspaceId, sourceId, plaintext);
	};

	// Items, change log, outbox and cursor commit together or not at all, so
	// the cursor can never move past data that wasn't stored.
	const emit = async (
		batch: Parameters<typeof upsertItems>[3],
		next: Cursor,
	) => {
		const tx = await pool.connect();
		try {
			await tx.query("BEGIN");
			const r = await upsertItems(tx, workspaceId, sourceId, batch);
			await forWorkspace(tx, workspaceId).saveCursor(sourceId, next);
			await tx.query("COMMIT");
			total.created += r.created;
			total.updated += r.updated;
			total.deleted += r.deleted;
		} catch (err) {
			await tx.query("ROLLBACK");
			throw err;
		} finally {
			tx.release();
		}
	};

	const finished = startSyncTimer(source.kind);
	await repo.setSourceStatus(sourceId, "syncing", undefined);
	try {
		await connector.sync(
			{
				source,
				cursor: await repo.getCursor<Cursor>(sourceId),
				creds,
				saveCreds,
				signal: options.signal ?? new AbortController().signal,
				target: options.target,
				repo,
			},
			emit,
		);
		await repo.setSourceStatus(sourceId, "healthy", null);
		finished({ result: "ok", ...total });
		return total;
	} catch (err) {
		// A rate limit is a pause, not a failure: the job is re-queued for the
		// reset time and everything stored so far stays stored.
		if (err instanceof RateLimited) {
			finished({ result: "rate_limited" });
			await repo.setSourceStatus(sourceId, "healthy", null);
			throw err;
		}
		finished({ result: "error" });
		const status = err instanceof PermanentError ? err.status : "failing";
		await repo.setSourceStatus(
			sourceId,
			status,
			safeErrorMessage(err, handedOut),
		);
		// Audited when the source first needs the owner, not on every retry.
		if (status === "needs_reconnect" && source.status !== "needs_reconnect") {
			await audit(pool, {
				workspaceId,
				actor: "system",
				action: "source.needs_reconnect",
				target: sourceId,
				result: "error",
			});
		}
		throw err;
	}
}
