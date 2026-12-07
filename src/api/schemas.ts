import { z } from "zod";
import { ERROR_STATUS } from "../core/errors.js";

// The response envelope as schemas: they validate what is sent and become
// the OpenAPI document, so the docs can't drift from the code.

const ERROR_CODES = Object.keys(ERROR_STATUS) as [
	keyof typeof ERROR_STATUS,
	...(keyof typeof ERROR_STATUS)[],
];

export const ErrorEnvelope = z
	.object({
		ok: z.literal(false),
		data: z.null(),
		error: z.object({
			code: z.enum(ERROR_CODES),
			message: z.string(),
			details: z
				.array(z.object({ path: z.string(), message: z.string() }))
				.optional(),
		}),
		request_id: z.string(),
	})
	.describe("Error");

export const envelope = <T extends z.ZodType>(data: T) =>
	z.object({
		ok: z.literal(true),
		data,
		error: z.null(),
		request_id: z.string(),
	});

export const timestamp = z.iso.datetime();
