import { VERSION } from "../index.js";
import { startTracing } from "./tracing.js";

// Loaded with `node --import ./dist/obs/register.js dist/main.js` so tracing
// starts before anything imports http, pg or undici. Off unless
// OTEL_EXPORTER_OTLP_ENDPOINT is set (the config validates the same value).
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || undefined;
startTracing({ version: VERSION, endpoint });
