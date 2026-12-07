import type { ErrorCode, ErrorDetail } from "./errors.js";

// Every JSON response has the same shape: {ok, data, error, request_id}.

export interface Envelope<T> {
	ok: boolean;
	data: T | null;
	error: { code: ErrorCode; message: string; details?: ErrorDetail[] } | null;
	request_id: string;
}

export function ok<T>(data: T, requestId: string): Envelope<T> {
	return { ok: true, data, error: null, request_id: requestId };
}

export function failure(
	code: ErrorCode,
	message: string,
	requestId: string,
	details?: ErrorDetail[],
): Envelope<never> {
	return {
		ok: false,
		data: null,
		error: details ? { code, message, details } : { code, message },
		request_id: requestId,
	};
}
