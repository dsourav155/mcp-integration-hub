import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import type pg from "pg";
import type { Cipher } from "../core/crypto.js";
import { newId } from "../core/ids.js";
import { consumeConnectToken } from "../db/connect-tokens.js";
import { createHttpClient, type HttpRequest } from "../http/client.js";
import type { Logger } from "../log.js";
import {
	type ConsentResult,
	completeGoogleConsent,
	startGoogleConsent,
} from "../oauth/google.js";

export interface AppDeps {
	pool: pg.Pool;
	cipher: Cipher;
	publicUrl: string;
	googleClientId: string | undefined;
	googleClientSecret?: () => string | undefined;
	request?: HttpRequest;
	logger?: Logger;
}

const REFUSED: Record<
	Exclude<ConsentResult, { ok: true }>["reason"],
	[number, string, string]
> = {
	invalid_state: [
		401,
		"UNAUTHENTICATED",
		"this sign-in link is invalid, expired or already used",
	],
	declined: [403, "FORBIDDEN", "calendar access was declined"],
	scope_missing: [403, "FORBIDDEN", "calendar read access was not granted"],
	exchange_failed: [502, "UPSTREAM_ERROR", "Google did not accept the sign-in"],
};

const text = (v: unknown) =>
	typeof v === "string" && v !== "" ? v : undefined;

function fail(
	reply: FastifyReply,
	status: number,
	code: string,
	message: string,
) {
	return reply.code(status).send({
		ok: false,
		data: null,
		error: { code, message },
		request_id: reply.request.id,
	});
}

// Only the OAuth start route so far. Fastify's own request logging is off:
// URLs here carry one-time tokens, so nothing logs a query string.
export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({ logger: false, genReqId: () => newId() });
	const request = deps.request ?? createHttpClient({ logger: deps.logger });

	const authFailed = async (req: FastifyRequest, target: string) => {
		await deps.pool.query(
			`INSERT INTO audit_log (actor, action, target, result, request_id)
			 VALUES ('anonymous', 'auth.failed', $1, 'denied', $2)`,
			[target, req.id],
		);
		deps.logger?.warn({ request_id: req.id, target }, "authentication failed");
	};

	app.get<{ Querystring: { token?: string } }>(
		"/oauth/google/start",
		async (req, reply) => {
			if (!deps.googleClientId) {
				return fail(reply, 503, "UNAVAILABLE", "Google is not configured");
			}
			const token = typeof req.query.token === "string" ? req.query.token : "";
			const workspaceId = await consumeConnectToken(deps.pool, token);
			if (!workspaceId) {
				await authFailed(req, "oauth.google.start");
				return fail(
					reply,
					401,
					"UNAUTHENTICATED",
					"the connect link is invalid, expired or already used",
				);
			}
			const location = await startGoogleConsent(
				deps.pool,
				deps.cipher,
				workspaceId,
				{ clientId: deps.googleClientId, publicUrl: deps.publicUrl },
			);
			return reply.redirect(location, 302);
		},
	);

	app.get<{ Querystring: Record<string, unknown> }>(
		"/oauth/google/callback",
		async (req, reply) => {
			const clientSecret = deps.googleClientSecret?.();
			if (!deps.googleClientId || !clientSecret) {
				return fail(reply, 503, "UNAVAILABLE", "Google is not configured");
			}
			const state = text(req.query.state);
			const code = text(req.query.code);
			const declined = text(req.query.error) !== undefined;
			if (!state || (!code && !declined)) {
				return fail(
					reply,
					422,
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
				return reply.send({
					ok: true,
					data: { source_id: result.sourceId },
					error: null,
					request_id: req.id,
				});
			}
			if (result.reason === "invalid_state") {
				await authFailed(req, "oauth.google.callback");
			}
			const [status, errCode, message] = REFUSED[result.reason];
			return fail(reply, status, errCode, message);
		},
	);

	return app;
}
