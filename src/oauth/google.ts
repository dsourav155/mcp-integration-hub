import { createHash, randomBytes } from "node:crypto";
import type { Cipher, EncryptedRecord } from "../core/crypto.js";
import type { Queryable } from "../db/pool.js";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const CALENDAR_SCOPE =
	"https://www.googleapis.com/auth/calendar.readonly";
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
