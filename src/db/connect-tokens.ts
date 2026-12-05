import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "./pool.js";

const PREFIX = "hubct_";
const TOKEN = /^hubct_[A-Za-z0-9_-]{43}$/;

const hash = (token: string) => createHash("sha256").update(token).digest();

// A one-time link token for starting an OAuth connection. Only its hash is
// stored; the token itself is shown once and works for 10 minutes.
export async function issueConnectToken(
	db: Queryable,
	workspaceId: string,
): Promise<string> {
	const token = PREFIX + randomBytes(32).toString("base64url");
	await db.query(
		`INSERT INTO connect_tokens (token_hash, workspace_id, expires_at)
		 VALUES ($1, $2, now() + interval '10 minutes')`,
		[hash(token), workspaceId],
	);
	return token;
}

// Marks the token used and returns its workspace, or null when it is
// unknown, expired or already used. One statement, so two concurrent
// requests can't both use the same token.
export async function consumeConnectToken(
	db: Queryable,
	token: string,
): Promise<string | null> {
	if (!TOKEN.test(token)) return null;
	const { rows } = await db.query<{ workspace_id: string }>(
		`UPDATE connect_tokens SET used_at = now()
		 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
		 RETURNING workspace_id`,
		[hash(token)],
	);
	return rows[0]?.workspace_id ?? null;
}
