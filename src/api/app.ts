import { randomBytes } from "node:crypto";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import {
	hasZodFastifySchemaValidationErrors,
	jsonSchemaTransform,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type pg from "pg";
import { z } from "zod";
import type { Cipher } from "../core/crypto.js";
import { failure, ok } from "../core/envelope.js";
import { ApiError, ERROR_STATUS, type ErrorCode } from "../core/errors.js";
import { newId } from "../core/ids.js";
import { audit } from "../db/audit.js";
import { createHttpClient, type HttpRequest } from "../http/client.js";
import { VERSION } from "../index.js";
import type { Logger } from "../log.js";
import { type McpHttpOptions, registerMcpHttp } from "../mcp/http.js";
import {
	type ConsentResult,
	completeGoogleConsent,
	startGoogleConsent,
} from "../oauth/google.js";
import { httpServerDuration, registry } from "../obs/metrics.js";
import { nameRequestSpan } from "../obs/tracing.js";
import { publicRoute, registerAuth, requireScope } from "./auth.js";
import { type RouteDeps, registerRoutes } from "./routes.js";
import { envelope } from "./schemas.js";
import { registerStatusRoutes, type StatusDeps } from "./status.js";

export interface AppDeps {
	pool: pg.Pool;
	cipher: Cipher;
	publicUrl: string;
	googleClientId: string | undefined;
	googleClientSecret?: () => string | undefined;
	request?: HttpRequest;
	logger?: Logger;
	/** Signs pagination cursors; a random one (valid for this process) if absent. */
	cursorSecret?: Buffer;
	enqueueSync?: RouteDeps["enqueueSync"];
	/** Serves MCP over Streamable HTTP at /mcp when set. */
	mcp?: McpHttpOptions;
	/** Build and readiness facts for /health, /ready and the status page. */
	status?: StatusDeps;
}

declare module "fastify" {
	interface FastifyReply {
		/** Sends `data` in the success envelope. */
		envelope(data: unknown, status?: number): FastifyReply;
		/** Sends an error in the envelope with its code's status. */
		fail(code: ErrorCode, message: string): FastifyReply;
	}
}

const REFUSED: Record<
	Exclude<ConsentResult, { ok: true }>["reason"],
	[ErrorCode, string]
> = {
	invalid_state: [
		"UNAUTHENTICATED",
		"this sign-in link is invalid, expired or already used",
	],
	declined: ["FORBIDDEN", "calendar access was declined"],
	scope_missing: ["FORBIDDEN", "calendar read access was not granted"],
	exchange_failed: ["UPSTREAM_ERROR", "Google did not accept the sign-in"],
};

const BODY_LIMIT = 64 * 1024;
const RATE_LIMIT_PER_MINUTE = 120;
// A caller's own request id is kept if it is short and plain; anything else
// (newlines, markup, very long values) is replaced so it can't pollute logs.
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

const text = (v: unknown) =>
	typeof v === "string" && v !== "" ? v : undefined;

// Fastify's own request logging is off: URLs here carry one-time tokens, so
// the access log below records the route pattern, never the URL.
export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({
		logger: false,
		bodyLimit: BODY_LIMIT,
		genReqId: (req) => {
			const given = req.headers["x-request-id"];
			return typeof given === "string" && REQUEST_ID.test(given)
				? given
				: newId();
		},
	});
	const request = deps.request ?? createHttpClient({ logger: deps.logger });
	// Route schemas are zod: they validate input and become the OpenAPI spec.
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);

	app.decorateReply(
		"envelope",
		function (this: FastifyReply, data: unknown, status = 200) {
			return this.code(status).send(ok(data, this.request.id));
		},
	);
	app.decorateReply(
		"fail",
		function (this: FastifyReply, code: ErrorCode, message: string) {
			return this.code(ERROR_STATUS[code]).send(
				failure(code, message, this.request.id),
			);
		},
	);

	app.addHook("onRequest", async (req, reply) => {
		reply.header("x-request-id", req.id);
		nameRequestSpan(req.method, req.routeOptions.url, req.id);
	});
	// A JSON API: nothing may be framed, scripted or loaded from responses.
	app.register(helmet, {
		contentSecurityPolicy: {
			useDefaults: false,
			directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
		},
	});
	// Collects every route registered after it into the OpenAPI document.
	app.register(swagger, {
		openapi: {
			openapi: "3.1.0",
			info: {
				title: "mcp-integration-hub API",
				version: VERSION,
				description:
					"Read synced GitHub, Google Calendar and feed items; manage sources. Every response uses the {ok, data, error, request_id} envelope.",
			},
			components: {
				securitySchemes: {
					apiKey: {
						type: "http",
						scheme: "bearer",
						description: "An API key: hub_<prefix>_<secret>",
					},
				},
			},
		},
		transform: jsonSchemaTransform,
	});
	// The docs page must not send the spec's URL to Swagger's online
	// validator, so the validator and its host in the CSP are both removed.
	app.register(swaggerUi, {
		routePrefix: "/docs",
		uiConfig: { validatorUrl: null },
		staticCSP: true,
		transformStaticCSP: (csp) => csp.replace(" validator.swagger.io", ""),
	});
	registerAuth(app, { pool: deps.pool, logger: deps.logger });
	// After authentication, so the limit belongs to the verified key; public
	// routes count per address. In memory: fine for one instance.
	app.register(rateLimit, {
		global: true,
		hook: "preHandler",
		max: RATE_LIMIT_PER_MINUTE,
		timeWindow: 60_000,
		keyGenerator: (req) =>
			req.auth ? `key:${req.auth.prefix}` : `ip:${req.ip}`,
		errorResponseBuilder: (_req, context) =>
			new ApiError("RATE_LIMITED", "too many requests; slow down", {
				retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1000)),
			}),
	});
	app.addHook("onResponse", async (req, reply) => {
		// The route pattern, never the URL: ids would make the label set unbounded.
		httpServerDuration.observe(
			{
				route: req.routeOptions.url ?? "unmatched",
				status: String(reply.statusCode),
			},
			reply.elapsedTime / 1000,
		);
		deps.logger?.info(
			{
				request_id: req.id,
				method: req.method,
				route: req.routeOptions.url ?? "(no route)",
				status: reply.statusCode,
				ms: Math.round(reply.elapsedTime),
			},
			"request",
		);
	});

	app.setNotFoundHandler((_req, reply) => {
		reply.fail("NOT_FOUND", "no such route");
	});

	app.setErrorHandler((err, req, reply) => {
		if (err instanceof ApiError) {
			if (err.retryAfterSeconds !== undefined) {
				reply.header("retry-after", String(err.retryAfterSeconds));
			}
			return reply
				.code(err.status)
				.send(failure(err.code, err.message, req.id, err.details));
		}
		if (hasZodFastifySchemaValidationErrors(err)) {
			return reply.code(422).send(
				failure(
					"VALIDATION_ERROR",
					"the request is not valid",
					req.id,
					err.validation.map((v) => ({
						path: v.instancePath.replace(/^\//, "").replaceAll("/", "."),
						message: v.message ?? "invalid",
					})),
				),
			);
		}
		const fastifyError = err as { statusCode?: number; code?: string };
		if (fastifyError.statusCode === 413) {
			return reply.fail("PAYLOAD_TOO_LARGE", "the request body is too large");
		}
		if (
			fastifyError.code?.startsWith("FST_") &&
			fastifyError.statusCode !== undefined &&
			fastifyError.statusCode >= 400 &&
			fastifyError.statusCode < 500
		) {
			return reply.fail("VALIDATION_ERROR", "the request could not be read");
		}
		// Anything else is a bug or an outage: the details stay in the logs.
		deps.logger?.error(
			{
				request_id: req.id,
				error: (err as Error).name,
				message: (err as Error).message,
			},
			"unhandled error",
		);
		return reply.fail("INTERNAL_ERROR", "internal error");
	});

	const authFailed = async (req: FastifyRequest, target: string) => {
		await audit(deps.pool, {
			actor: "anonymous",
			action: "auth.failed",
			target,
			result: "denied",
			requestId: req.id,
		});
		deps.logger?.warn({ request_id: req.id, target }, "authentication failed");
	};

	// The application routes load after the plugins above, so every route gets
	// the rate limit (plugins attach to routes as they are registered).
	app.register(async (scope) => {
		// Starts a Google Calendar connection for the key's workspace and returns
		// the consent URL to open in a browser.
		const api = scope.withTypeProvider<ZodTypeProvider>();

		// The generated spec itself (public).
		api.get(
			"/openapi.json",
			{ ...publicRoute, schema: { hide: true } },
			async () => scope.swagger(),
		);

		api.post(
			"/v1/connect/google",
			{
				...requireScope("admin"),
				schema: {
					summary:
						"Start a Google Calendar connection; open the consent URL in a browser",
					response: { 200: envelope(z.object({ consent_url: z.string() })) },
				},
			},
			async (req, reply) => {
				if (!deps.googleClientId) {
					return reply.fail("UNAVAILABLE", "Google is not configured");
				}
				const workspaceId = req.auth?.workspaceId as string;
				const consentUrl = await startGoogleConsent(
					deps.pool,
					deps.cipher,
					workspaceId,
					{ clientId: deps.googleClientId, publicUrl: deps.publicUrl },
				);
				return reply.envelope({ consent_url: consentUrl });
			},
		);

		registerStatusRoutes(
			scope,
			deps.pool,
			deps.status ?? { roles: [], commit: "dev", queueReady: () => true },
		);

		registerRoutes(scope, {
			pool: deps.pool,
			cipher: deps.cipher,
			request,
			cursorSecret: deps.cursorSecret ?? randomBytes(32),
			enqueueSync: deps.enqueueSync,
		});

		if (deps.mcp) {
			registerMcpHttp(
				scope,
				{
					pool: deps.pool,
					enqueueSync: deps.enqueueSync,
					onError: (err) =>
						deps.logger?.error(
							{ error: (err as Error).name },
							"mcp tool failed",
						),
				},
				deps.mcp,
			);
		}

		// Counts across every workspace, so only an admin key may read them.
		api.get(
			"/metrics",
			{
				...requireScope("admin"),
				schema: {
					summary: "Prometheus metrics (text exposition format)",
					response: { 200: z.string() },
				},
			},
			async (_req, reply) =>
				reply.type(registry.contentType).send(await registry.metrics()),
		);

		// Public: Google redirects the browser here; the single-use state is the guard.
		api.get(
			"/oauth/google/callback",
			{
				...publicRoute,
				schema: {
					summary: "Google's redirect after consent (opened by the browser)",
					querystring: z.object({
						state: z.string().max(512).optional(),
						code: z.string().max(2048).optional(),
						error: z.string().max(200).optional(),
					}),
					response: { 200: envelope(z.object({ source_id: z.string() })) },
				},
			},
			async (req, reply) => {
				const clientSecret = deps.googleClientSecret?.();
				if (!deps.googleClientId || !clientSecret) {
					return reply.fail("UNAVAILABLE", "Google is not configured");
				}
				const state = text(req.query.state);
				const code = text(req.query.code);
				const declined = text(req.query.error) !== undefined;
				if (!state || (!code && !declined)) {
					return reply.fail(
						"VALIDATION_ERROR",
						"the callback needs a state and a code",
					);
				}
				const result = await completeGoogleConsent(
					deps.pool,
					deps.cipher,
					request,
					{
						state,
						code,
						declined,
						clientId: deps.googleClientId,
						clientSecret,
						publicUrl: deps.publicUrl,
					},
					deps.logger,
				);
				if (result.ok) {
					return reply.envelope({ source_id: result.sourceId });
				}
				if (result.reason === "invalid_state") {
					await authFailed(req, "oauth.google.callback");
				}
				const [errCode, message] = REFUSED[result.reason];
				return reply.fail(errCode, message);
			},
		);
	});

	return app;
}
