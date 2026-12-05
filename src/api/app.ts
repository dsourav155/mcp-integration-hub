import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { Cipher } from "../core/crypto.js";
import { newId } from "../core/ids.js";
import { consumeConnectToken } from "../db/connect-tokens.js";
import type { Queryable } from "../db/pool.js";
import type { Logger } from "../log.js";
import { startGoogleConsent } from "../oauth/google.js";

export interface AppDeps {
	pool: Queryable;
	cipher: Cipher;
	publicUrl: string;
	googleClientId: string | undefined;
	logger?: Logger;
}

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

	app.get<{ Querystring: { token?: string } }>(
		"/oauth/google/start",
		async (req, reply) => {
			if (!deps.googleClientId) {
				return fail(reply, 503, "UNAVAILABLE", "Google is not configured");
			}
			const token = typeof req.query.token === "string" ? req.query.token : "";
			const workspaceId = await consumeConnectToken(deps.pool, token);
			if (!workspaceId) {
				await deps.pool.query(
					`INSERT INTO audit_log (actor, action, target, result, request_id)
					 VALUES ('anonymous', 'auth.failed', 'oauth.google.start', 'denied', $1)`,
					[req.id],
				);
				deps.logger?.warn(
					{ request_id: req.id },
					"oauth start refused: invalid connect token",
				);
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

	return app;
}
