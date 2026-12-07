import type { z } from "zod";

// Every error a client can see: a stable code and its HTTP status.
export const ERROR_STATUS = {
	VALIDATION_ERROR: 422,
	UNAUTHENTICATED: 401,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	PAYLOAD_TOO_LARGE: 413,
	RATE_LIMITED: 429,
	UPSTREAM_ERROR: 502,
	UNAVAILABLE: 503,
	INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorDetail {
	path: string;
	message: string;
}

// An error meant for the client: its message is shown as is, so it must
// never contain secrets, SQL or provider responses.
export class ApiError extends Error {
	override name = "ApiError";
	readonly details: ErrorDetail[] | undefined;
	readonly retryAfterSeconds: number | undefined;

	constructor(
		readonly code: ErrorCode,
		message: string,
		options: { details?: ErrorDetail[]; retryAfterSeconds?: number } = {},
	) {
		super(message);
		this.details = options.details;
		this.retryAfterSeconds = options.retryAfterSeconds;
	}

	get status(): number {
		return ERROR_STATUS[this.code];
	}
}

// Validates input against a zod schema; failures become a 422 listing each
// offending field (path and zod's message, never the value).
export function parse<T extends z.ZodType>(
	schema: T,
	value: unknown,
): z.infer<T> {
	const result = schema.safeParse(value);
	if (result.success) return result.data;
	throw new ApiError("VALIDATION_ERROR", "the request is not valid", {
		details: result.error.issues.map((i) => ({
			path: i.path.join("."),
			message: i.message,
		})),
	});
}
