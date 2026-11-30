import { type DestinationStream, type Logger, pino } from "pino";

export const REDACT_PATHS = [
	"req.headers.authorization",
	"req.headers.cookie",
	"*.token",
	"*.secret",
	"*.refresh_token",
	"*.access_token",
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
