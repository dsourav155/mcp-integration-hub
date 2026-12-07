import {
	type Attributes,
	type Context,
	context,
	propagation,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
	BatchSpanProcessor,
	type ReadableSpan,
	SimpleSpanProcessor,
	type Span,
	type SpanExporter,
	type SpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";

export const SERVICE_NAME = "mcp-integration-hub";

export interface Tracing {
	/** Exports everything finished so far. */
	flush(): Promise<void>;
	/** Flushes and stops; spans after this are dropped. */
	shutdown(): Promise<void>;
}

// Strips the query string (and fragment) from anything that looks like a
// URL or request target: OAuth callbacks carry one-time codes there, and
// list filters can carry personal data.
export function stripQuery(value: string): string {
	const cut = value.search(/[?#]/);
	return cut === -1 ? value : value.slice(0, cut);
}

const URL_ATTRIBUTE = /(^|\.)(url|target|query)(\.|$)|^url\.full$|^http\.url$/;

// Runs on every span as it starts, before any exporter can see it, so a
// newly added instrumentation can't leak a query string either.
class RedactingProcessor implements SpanProcessor {
	onStart(span: Span, _parent: Context): void {
		const attributes = (span as unknown as { attributes: Attributes })
			.attributes;
		for (const [key, value] of Object.entries(attributes)) {
			if (typeof value !== "string" || !URL_ATTRIBUTE.test(key)) continue;
			if (key.endsWith(".query")) span.setAttribute(key, "[redacted]");
			else if (/[?#]/.test(value)) span.setAttribute(key, stripQuery(value));
		}
	}
	onEnd(_span: ReadableSpan): void {}
	async forceFlush(): Promise<void> {}
	async shutdown(): Promise<void> {}
}

const UNTRACED_PATHS = new Set(["/health", "/ready", "/metrics"]);

let current: Tracing | undefined;

// Starts tracing when there is somewhere to send spans: an OTLP endpoint
// (production: OTEL_EXPORTER_OTLP_ENDPOINT, e.g. a local Jaeger) or an
// exporter passed in (tests). Without either, tracing stays off and the
// API's no-op tracer costs nothing. Must run before http, pg and undici are
// loaded so their instrumentation can attach.
export function startTracing(options: {
	version: string;
	endpoint?: string;
	exporter?: SpanExporter;
}): Tracing | undefined {
	if (current) return current;
	if (!options.endpoint && !options.exporter) return undefined;

	const exporter =
		options.exporter ??
		new OTLPTraceExporter({
			url: `${options.endpoint?.replace(/\/$/, "")}/v1/traces`,
		});
	const provider = new TracerProvider({
		resource: resourceFromAttributes({
			"service.name": SERVICE_NAME,
			"service.version": options.version,
		}),
		spanProcessors: [
			new RedactingProcessor(),
			options.exporter
				? new SimpleSpanProcessor({ exporter })
				: new BatchSpanProcessor({ exporter }),
		],
	});
	context.setGlobalContextManager(
		new AsyncLocalStorageContextManager().enable(),
	);
	propagation.setGlobalPropagator(new W3CTraceContextPropagator());
	trace.setGlobalTracerProvider(provider);
	registerInstrumentations({
		instrumentations: [
			// Headers and bodies are never recorded (the default). Probes and
			// scrapes arrive every few seconds and would drown real traces.
			new HttpInstrumentation({
				ignoreIncomingRequestHook: (req) =>
					UNTRACED_PATHS.has((req.url ?? "").split("?")[0] ?? ""),
			}),
			new UndiciInstrumentation(),
			// Only queries made inside a request or job: background polling
			// by the queue would otherwise flood the traces. SQL text is
			// recorded without its parameter values.
			new PgInstrumentation({
				requireParentSpan: true,
				enhancedDatabaseReporting: false,
				ignoreConnectSpans: true,
			}),
		],
	});

	current = {
		flush: () => provider.forceFlush(),
		shutdown: async () => {
			await provider.shutdown();
			current = undefined;
		},
	};
	return current;
}

/** Flushes and stops tracing if it was started; safe to call either way. */
export async function stopTracing(): Promise<void> {
	await current?.shutdown();
}

const tracer = () => trace.getTracer(SERVICE_NAME);

// Runs `run` inside a new active span. The error status carries only the
// error's name: messages from providers can quote tokens or content.
export function inSpan<T>(
	name: string,
	attributes: Attributes,
	run: () => Promise<T>,
): Promise<T> {
	return tracer().startActiveSpan(name, { attributes }, async (span) => {
		try {
			return await run();
		} catch (err) {
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: (err as Error)?.name ?? "Error",
			});
			throw err;
		} finally {
			span.end();
		}
	});
}

/** Wraps one queue job in a span with its id, queue and source. */
export function traceJob<T>(
	job: { id: string; queue: string; sourceId?: string },
	run: () => Promise<T>,
): Promise<T> {
	const kind = job.queue.startsWith("sync.") ? job.queue.slice(5) : undefined;
	return inSpan(
		`job ${job.queue}`,
		{
			"job.id": job.id,
			"job.queue": job.queue,
			...(kind ? { "source.kind": kind } : {}),
			...(job.sourceId ? { "source.id": job.sourceId } : {}),
		},
		run,
	);
}

/** Names the current request span after its route and tags its request id. */
export function nameRequestSpan(
	method: string,
	route: string | undefined,
	requestId: string,
): void {
	const span = trace.getActiveSpan();
	if (!span) return;
	if (route) {
		span.updateName(`${method} ${route}`);
		span.setAttribute("http.route", route);
	}
	span.setAttribute("hub.request_id", requestId);
}
