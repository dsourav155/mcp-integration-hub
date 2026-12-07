import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { SyncContext } from "../connectors/types.js";
import type { Cipher, EncryptedRecord } from "../core/crypto.js";
import { newId } from "../core/ids.js";
import { audit } from "../db/audit.js";
import { saveCredential } from "../db/credentials.js";
import type { Queryable } from "../db/pool.js";
import type { HttpRequest } from "../http/client.js";
import type { Logger } from "../log.js";
import { PermanentError } from "../queue/jobs.js";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const CALENDAR_SCOPE =
	"https://www.googleapis.com/auth/calendar.readonly";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CALLBACK_PATH = "/oauth/google/callback";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// oauth_states keeps the encrypted verifier in one column:
// [kid length][kid][nonce][tag][ciphertext].
function pack(r: EncryptedRecord): Buffer {
	const kid = Buffer.from(r.kid, "utf8");
	return Buffer.concat([
		Buffer.from([kid.length]),
		kid,
		r.nonce,
		r.tag,
		r.ciphertext,
	]);
}

function unpack(b: Buffer): EncryptedRecord {
	const n = b[0] ?? 0;
	const nonceAt = 1 + n;
	const tagAt = nonceAt + NONCE_BYTES;
	const dataAt = tagAt + TAG_BYTES;
	return {
		kid: b.subarray(1, nonceAt).toString("utf8"),
		nonce: b.subarray(nonceAt, tagAt),
		tag: b.subarray(tagAt, dataAt),
		ciphertext: b.subarray(dataAt),
	};
}

// Creates a single-use state for one consent attempt (10 minutes) and
// returns the Google consent URL. The PKCE verifier stays here, encrypted
// with the state as AAD; only its S256 challenge goes to the browser.
export async function startGoogleConsent(
	db: Queryable,
	cipher: Cipher,
	workspaceId: string,
	opts: { clientId: string; publicUrl: string },
): Promise<string> {
	const state = randomBytes(32).toString("base64url");
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	await db.query(
		`INSERT INTO oauth_states (state, workspace_id, code_verifier_enc, expires_at)
		 VALUES ($1, $2, $3, now() + interval '10 minutes')`,
		[state, workspaceId, pack(cipher.encrypt(verifier, state))],
	);

	const url = new URL(GOOGLE_AUTH_URL);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: opts.clientId,
		// Fixed by config, never derived from the request's Host header.
		redirect_uri: new URL(CALLBACK_PATH, opts.publicUrl).href,
		scope: CALENDAR_SCOPE,
		access_type: "offline",
		prompt: "consent",
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
	}).toString();
	return url.href;
}

export async function loadCodeVerifier(
	db: Queryable,
	cipher: Cipher,
	state: string,
): Promise<string | null> {
	const { rows } = await db.query<{ code_verifier_enc: Buffer }>(
		"SELECT code_verifier_enc FROM oauth_states WHERE state = $1",
		[state],
	);
	const enc = rows[0]?.code_verifier_enc;
	return enc ? cipher.decrypt(unpack(enc), state) : null;
}

const TokenResponse = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	expires_in: z.number().int().positive(),
	scope: z.string(),
});

export type ConsentResult =
	| { ok: true; sourceId: string }
	| {
			ok: false;
			reason:
				| "invalid_state"
				| "declined"
				| "exchange_failed"
				| "scope_missing";
	  };

// Finishes a consent attempt. The state is marked used in the same
// transaction that stores the tokens, so it can complete only once; if the
// exchange fails nothing is stored and the state is left as it was.
export async function completeGoogleConsent(
	pool: pg.Pool,
	cipher: Cipher,
	request: HttpRequest,
	input: {
		state: string;
		code: string | undefined;
		declined: boolean;
		clientId: string;
		clientSecret: string;
		publicUrl: string;
	},
	logger?: Logger,
): Promise<ConsentResult> {
	const tx = await pool.connect();
	const fail = async (
		reason: Exclude<ConsentResult, { ok: true }>["reason"],
	) => {
		await tx.query("ROLLBACK");
		return { ok: false as const, reason };
	};
	try {
		await tx.query("BEGIN");
		const { rows } = await tx.query<{
			workspace_id: string;
			code_verifier_enc: Buffer;
		}>(
			`UPDATE oauth_states SET used_at = now()
			 WHERE state = $1 AND used_at IS NULL AND expires_at > now()
			 RETURNING workspace_id, code_verifier_enc`,
			[input.state],
		);
		const row = rows[0];
		if (!row) return await fail("invalid_state");
		if (input.declined || !input.code) {
			// Burn the state: this attempt is over.
			await tx.query("COMMIT");
			return { ok: false, reason: "declined" };
		}
		const verifier = cipher.decrypt(unpack(row.code_verifier_enc), input.state);

		let tokens: z.infer<typeof TokenResponse>;
		try {
			const res = await request(GOOGLE_TOKEN_URL, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					accept: "application/json",
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: input.code,
					code_verifier: verifier,
					client_id: input.clientId,
					client_secret: input.clientSecret,
					redirect_uri: new URL(CALLBACK_PATH, input.publicUrl).href,
				}).toString(),
			});
			if (res.status !== 200) {
				logger?.warn({ status: res.status }, "google code exchange refused");
				return await fail("exchange_failed");
			}
			tokens = TokenResponse.parse(JSON.parse(res.body.toString("utf8")));
		} catch (err) {
			logger?.warn(
				{ error: (err as Error).name },
				"google code exchange failed",
			);
			return await fail("exchange_failed");
		}
		if (!tokens.scope.split(" ").includes(CALENDAR_SCOPE)) {
			return await fail("scope_missing");
		}

		// One calendar source per workspace: reconnecting reuses it.
		const { rows: src } = await tx.query<{ id: string }>(
			`INSERT INTO sources (id, workspace_id, kind, settings)
			 VALUES ($1, $2, 'gcal', '{"account":"primary"}')
			 ON CONFLICT (workspace_id, kind, (settings->>'account'))
			 DO UPDATE SET status = 'new', last_error = NULL
			 RETURNING id`,
			[newId(), row.workspace_id],
		);
		const sourceId = src[0]?.id as string;
		await saveCredential(
			tx,
			cipher,
			row.workspace_id,
			sourceId,
			JSON.stringify({
				access_token: tokens.access_token,
				refresh_token: tokens.refresh_token,
				expires_at: new Date(
					Date.now() + tokens.expires_in * 1000,
				).toISOString(),
			}),
		);
		await audit(tx, {
			workspaceId: row.workspace_id,
			actor: "owner",
			action: "source.connected",
			target: sourceId,
			result: "ok",
		});
		await tx.query("COMMIT");
		return { ok: true, sourceId };
	} catch (err) {
		await tx.query("ROLLBACK");
		throw err;
	} finally {
		tx.release();
	}
}

const StoredTokens = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	expires_at: z.iso.datetime(),
});

const RefreshResponse = z.object({
	access_token: z.string().min(1),
	expires_in: z.number().int().positive(),
	refresh_token: z.string().min(1).optional(),
});

const REFRESH_EARLY_MS = 60_000;

// Returns a function that gives a sync a usable access token: the stored one
// while it has more than 60 s left, otherwise a refreshed one (saved back).
// Revoked or expired consent (invalid_grant) needs the owner to reconnect.
export function createGoogleTokens(deps: {
	request: HttpRequest;
	clientId: string;
	clientSecret: string;
	now?: () => number;
	logger?: Logger;
}) {
	const now = deps.now ?? Date.now;
	return async (
		ctx: Pick<SyncContext<unknown>, "creds" | "saveCreds">,
	): Promise<string> => {
		let tokens: z.infer<typeof StoredTokens>;
		try {
			tokens = StoredTokens.parse(JSON.parse(await ctx.creds()));
		} catch (err) {
			if (err instanceof PermanentError) throw err;
			throw new PermanentError(
				"stored Google tokens are unreadable; reconnect",
			);
		}
		if (Date.parse(tokens.expires_at) - REFRESH_EARLY_MS > now()) {
			return tokens.access_token;
		}

		const res = await deps.request(GOOGLE_TOKEN_URL, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: tokens.refresh_token,
				client_id: deps.clientId,
				client_secret: deps.clientSecret,
			}).toString(),
		});
		if (res.status !== 200) {
			const error = googleError(res.body);
			deps.logger?.warn(
				{ status: res.status, error },
				"google token refresh refused",
			);
			if (error === "invalid_grant") {
				throw new PermanentError(
					"Google access was revoked or has expired; reconnect the calendar",
				);
			}
			if (res.status >= 400 && res.status < 500) {
				throw new PermanentError(
					`Google refused the token refresh (${error ?? res.status})`,
					"failing",
				);
			}
			throw new Error(`Google token refresh failed with ${res.status}`);
		}
		const fresh = RefreshResponse.parse(JSON.parse(res.body.toString("utf8")));
		const next = {
			access_token: fresh.access_token,
			refresh_token: fresh.refresh_token ?? tokens.refresh_token,
			expires_at: new Date(now() + fresh.expires_in * 1000).toISOString(),
		};
		await ctx.saveCreds(JSON.stringify(next));
		return next.access_token;
	};
}

// The OAuth error code only (e.g. "invalid_grant"); never the description.
function googleError(body: Buffer): string | undefined {
	try {
		const code = (JSON.parse(body.toString("utf8")) as { error?: unknown })
			.error;
		return typeof code === "string" && /^[a-z_]{1,40}$/.test(code)
			? code
			: undefined;
	} catch {
		return undefined;
	}
}

export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

// Revoking the refresh token ends the whole grant. Best effort: false when
// the stored tokens are unreadable or Google doesn't confirm.
export async function revokeGoogleAccess(
	request: HttpRequest,
	storedTokens: string,
): Promise<boolean> {
	let token: string;
	try {
		token = StoredTokens.parse(JSON.parse(storedTokens)).refresh_token;
	} catch {
		return false;
	}
	try {
		const res = await request(GOOGLE_REVOKE_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token }).toString(),
		});
		return res.status === 200;
	} catch {
		return false;
	}
}
