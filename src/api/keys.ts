import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { newId } from "../core/ids.js";
import type { Queryable } from "../db/pool.js";

export const SCOPES = ["read", "sync", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

// hub_<8-char prefix>_<32-char secret>, both base62. The prefix finds the
// row; only sha256(secret) is stored.
export const KEY_FORMAT = /^hub_([0-9A-Za-z]{8})_([0-9A-Za-z]{32})$/;
const BEARER = /^Bearer (hub_[0-9A-Za-z]{8}_[0-9A-Za-z]{32})$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Uniform base62 from random bytes: bytes ≥ 248 are skipped, so every
// character is equally likely (no modulo bias).
function base62(length: number): string {
	let out = "";
	while (out.length < length) {
		for (const b of randomBytes(length * 2)) {
			if (b < 248 && out.length < length) out += BASE62[b % 62];
		}
	}
	return out;
}

const hash = (secret: string) => createHash("sha256").update(secret).digest();
// Compared against when the prefix is unknown, so a miss costs the same.
const DUMMY_HASH = hash(base62(32));

export interface ApiKeyIdentity {
	keyId: string;
	prefix: string;
	workspaceId: string;
	scopes: Scope[];
}

export function assertScopes(
	scopes: readonly string[],
): asserts scopes is Scope[] {
	if (
		scopes.length === 0 ||
		!scopes.every((s) => (SCOPES as readonly string[]).includes(s))
	) {
		throw new Error(`scopes must be a non-empty list of: ${SCOPES.join(", ")}`);
	}
}

export async function createKey(
	db: Queryable,
	workspaceId: string,
	scopes: Scope[],
): Promise<{ key: string; prefix: string }> {
	assertScopes(scopes);
	const prefix = base62(8);
	const secret = base62(32);
	await db.query(
		`INSERT INTO api_keys (id, workspace_id, prefix, secret_hash, scopes)
		 VALUES ($1, $2, $3, $4, $5)`,
		[newId(), workspaceId, prefix, hash(secret), [...new Set(scopes)]],
	);
	return { key: `hub_${prefix}_${secret}`, prefix };
}

// The identity behind an Authorization header, or null for anything that
// isn't a live key: unknown, wrong secret, revoked or malformed all look the
// same to the caller. No cache, so a revoked key fails on its next request.
export async function authenticate(
	db: Queryable,
	authorization: string | undefined,
): Promise<ApiKeyIdentity | null> {
	const key = authorization?.match(BEARER)?.[1];
	const parts = key?.match(KEY_FORMAT);
	if (!parts?.[1] || !parts[2]) return null;
	const [, prefix, secret] = parts;

	const { rows } = await db.query<{
		id: string;
		workspace_id: string;
		secret_hash: Buffer;
		scopes: Scope[];
	}>(
		`SELECT id, workspace_id, secret_hash, scopes FROM api_keys
		 WHERE prefix = $1 AND revoked_at IS NULL`,
		[prefix],
	);
	const row = rows[0];
	const matches = timingSafeEqual(hash(secret), row?.secret_hash ?? DUMMY_HASH);
	if (!row || !matches) return null;

	// At most one write per key per minute, however busy the key is.
	await db.query(
		`UPDATE api_keys SET last_used_at = now()
		 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
		[row.id],
	);
	return {
		keyId: row.id,
		prefix,
		workspaceId: row.workspace_id,
		scopes: row.scopes,
	};
}

// Revokes a live key; returns its workspace, or null if there was none.
export async function revokeKey(
	db: Queryable,
	prefix: string,
): Promise<{ workspaceId: string } | null> {
	const { rows } = await db.query<{ workspace_id: string }>(
		`UPDATE api_keys SET revoked_at = now()
		 WHERE prefix = $1 AND revoked_at IS NULL
		 RETURNING workspace_id`,
		[prefix],
	);
	return rows[0] ? { workspaceId: rows[0].workspace_id } : null;
}

export interface KeySummary {
	prefix: string;
	scopes: Scope[];
	createdAt: Date;
	lastUsedAt: Date | null;
	revokedAt: Date | null;
}

export async function listKeys(
	db: Queryable,
	workspaceId: string,
): Promise<KeySummary[]> {
	const { rows } = await db.query<KeySummary>(
		`SELECT prefix, scopes, created_at AS "createdAt",
		        last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"
		 FROM api_keys WHERE workspace_id = $1 ORDER BY created_at, prefix`,
		[workspaceId],
	);
	return rows;
}
