import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "../core/errors.js";

// Pagination cursors are opaque to clients: base64url JSON plus an HMAC, so
// a cursor can't be edited, forged, or reused on another listing.
const SIG_BYTES = 16;

function sign(secret: Buffer, payload: string): Buffer {
	return createHmac("sha256", secret)
		.update(payload)
		.digest()
		.subarray(0, SIG_BYTES);
}

export function encodeCursor(
	secret: Buffer,
	kind: string,
	position: Record<string, string>,
): string {
	const payload = Buffer.from(
		JSON.stringify({ k: kind, ...position }),
	).toString("base64url");
	return `${payload}.${sign(secret, payload).toString("base64url")}`;
}

export function decodeCursor(
	secret: Buffer,
	kind: string,
	cursor: string,
): Record<string, string> {
	const invalid = () =>
		new ApiError(
			"VALIDATION_ERROR",
			"the cursor is not valid for this listing",
		);
	const [payload, sig, extra] = cursor.split(".");
	if (!payload || !sig || extra !== undefined) throw invalid();
	const given = Buffer.from(sig, "base64url");
	const expected = sign(secret, payload);
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
		throw invalid();
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		throw invalid();
	}
	const { k, ...position } = value as Record<string, unknown>;
	if (
		k !== kind ||
		!Object.values(position).every((v) => typeof v === "string")
	) {
		throw invalid();
	}
	return position as Record<string, string>;
}
