import { type DestinationStream, type Logger, pino } from "pino";

const SECRET_FIELDS = [
	"token",
	"secret",
	"access_token",
	"refresh_token",
	"authorization",
];

// pino's `*` matches exactly one level, so each field is listed both at the
// top level and one level down.
export const REDACT_PATHS = [
	...SECRET_FIELDS,
	...SECRET_FIELDS.map((f) => `*.${f}`),
	"req.headers.authorization",
	"req.headers.cookie",
	"body",
];

export type { Logger };

export function createLogger(
	options: { level: string },
	stream?: DestinationStream,
): Logger {
	return pino(
		{
			level: options.level,
			base: undefined,
			timestamp: pino.stdTimeFunctions.isoTime,
			redact: { paths: REDACT_PATHS, censor: "[redacted]" },
		},
		stream ?? pino.destination(1),
	);
}
