import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Logger } from "../log.js";
import { type ApiKeyIdentity, authenticate, type Scope } from "./keys.js";

declare module "fastify" {
	interface FastifyContextConfig {
		/** The scope a key needs for this route. */
		scope?: Scope;
		/** Reachable without a key (e.g. the OAuth callback, protected by its state). */
		public?: boolean;
	}
	interface FastifyRequest {
		/** The key behind this request; set on every non-public route. */
		auth: ApiKeyIdentity | null;
	}
	interface FastifyInstance {
		/** Every registered route and the access it requires. */
		routeTable: RouteEntry[];
	}
}

export interface RouteEntry {
	method: string;
	url: string;
	scope: Scope | undefined;
	public: boolean;
}

export const requireScope = (scope: Scope) => ({ config: { scope } });
export const publicRoute = { config: { public: true } };

const UNAUTHENTICATED = "a valid API key is required";
// Only the prefix of whatever was presented is ever recorded.
const PRESENTED_PREFIX = /^Bearer hub_([0-9A-Za-z]{8})_/;

// Deny by default: a route must declare a scope or say it is public, or it
// can't be registered. Every non-public request needs a live key with that
// scope; refusals are audited by key prefix, never with the secret.
export function registerAuth(
	app: FastifyInstance,
	deps: { pool: pg.Pool; logger?: Logger },
): void {
	const routes: RouteEntry[] = [];
	app.decorate("routeTable", routes);
	app.decorateRequest("auth", null);

	app.addHook("onRoute", (route) => {
		const config = route.config ?? {};
		if (!config.public && !config.scope) {
			throw new Error(
				`route ${route.url} must declare a scope or be marked public`,
			);
		}
		for (const method of [route.method].flat()) {
			routes.push({
				method,
				url: route.url,
				scope: config.scope,
				public: config.public === true,
			});
		}
	});

	const refuse = async (
		req: FastifyRequest,
		actor: string,
		workspaceId: string | null,
		result: "denied" | "forbidden",
	) => {
		await deps.pool.query(
			`INSERT INTO audit_log (workspace_id, actor, action, target, result, request_id)
			 VALUES ($1, $2, 'auth.failed', $3, $4, $5)`,
			[workspaceId, actor, req.routeOptions.url, result, req.id],
		);
		deps.logger?.warn(
			{ request_id: req.id, actor, route: req.routeOptions.url, result },
			"authentication failed",
		);
	};

	app.addHook("onRequest", async (req, reply) => {
		const config = req.routeOptions.config;
		// Unknown routes fall through to the 404 handler.
		if (req.routeOptions.url === undefined || config.public) return;

		const header = req.headers.authorization;
		const identity = await authenticate(deps.pool, header);
		if (!identity) {
			const actor = header?.match(PRESENTED_PREFIX)?.[1] ?? "unknown";
			await refuse(req, actor, null, "denied");
			return reply.fail("UNAUTHENTICATED", UNAUTHENTICATED);
		}
		if (!config.scope || !identity.scopes.includes(config.scope)) {
			await refuse(req, identity.prefix, identity.workspaceId, "forbidden");
			return reply.fail(
				"FORBIDDEN",
				`this key does not have the ${config.scope ?? "required"} scope`,
			);
		}
		req.auth = identity;
	});
}
