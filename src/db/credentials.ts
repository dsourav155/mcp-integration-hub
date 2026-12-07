import type pg from "pg";
import type { Cipher, EncryptedRecord } from "../core/crypto.js";
import { audit } from "./audit.js";
import type { Queryable } from "./pool.js";

// The source id is the AAD, so a ciphertext copied onto another source
// fails to decrypt instead of handing out the wrong account's token.
export async function saveCredential(
	db: Queryable,
	cipher: Cipher,
	workspaceId: string,
	sourceId: string,
	plaintext: string,
): Promise<void> {
	const rec = cipher.encrypt(plaintext, sourceId);
	const { rowCount } = await db.query(
		`INSERT INTO credentials (source_id, kid, nonce, ciphertext, tag)
		 SELECT id, $3, $4, $5, $6 FROM sources WHERE workspace_id = $1 AND id = $2
		 ON CONFLICT (source_id) DO UPDATE SET
		   kid = excluded.kid, nonce = excluded.nonce,
		   ciphertext = excluded.ciphertext, tag = excluded.tag`,
		[workspaceId, sourceId, rec.kid, rec.nonce, rec.ciphertext, rec.tag],
	);
	if (rowCount !== 1) throw new Error("source not found");
}

export async function loadCredential(
	db: Queryable,
	cipher: Cipher,
	workspaceId: string,
	sourceId: string,
): Promise<string | null> {
	const { rows } = await db.query<EncryptedRecord>(
		`SELECT c.kid, c.nonce, c.ciphertext, c.tag
		 FROM credentials c JOIN sources s ON s.id = c.source_id
		 WHERE s.workspace_id = $1 AND c.source_id = $2`,
		[workspaceId, sourceId],
	);
	const rec = rows[0];
	return rec ? cipher.decrypt(rec, sourceId) : null;
}

// Re-encrypts every credential not under the active key, in one transaction
// with its audit row. Any failure rolls everything back, so the old key is
// still needed and must not be removed yet.
export async function rotateCredentials(
	pool: pg.Pool,
	cipher: Cipher,
): Promise<number> {
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const { rows } = await tx.query<EncryptedRecord & { source_id: string }>(
			`SELECT source_id, kid, nonce, ciphertext, tag FROM credentials
			 WHERE kid <> $1 FOR UPDATE`,
			[cipher.activeKid],
		);
		for (const row of rows) {
			const rec = cipher.encrypt(
				cipher.decrypt(row, row.source_id),
				row.source_id,
			);
			await tx.query(
				"UPDATE credentials SET kid = $2, nonce = $3, ciphertext = $4, tag = $5 WHERE source_id = $1",
				[row.source_id, rec.kid, rec.nonce, rec.ciphertext, rec.tag],
			);
		}
		await audit(tx, {
			actor: "owner",
			action: "credentials.rotated",
			target: cipher.activeKid,
			result: `ok: ${rows.length}`,
		});
		await tx.query("COMMIT");
		return rows.length;
	} catch (err) {
		await tx.query("ROLLBACK");
		throw err;
	} finally {
		tx.release();
	}
}
