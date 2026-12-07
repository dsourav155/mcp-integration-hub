import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { ApiError } from "../core/errors.js";
import { audit } from "../db/audit.js";
import type { Logger } from "../log.js";
import { type ApiKeyIdentity, authenticate, type Scope } from "./keys.js";
import { ErrorEnvelope } from "./schemas.js";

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
// Failed key checks per address per minute before the address is turned away
// without looking anything up: a flood of bad keys can't make every request
// cost a key lookup and an audit row.
const MAX_FAILURES = 30;
const FAILURE_WINDOW_MS = 60_000;
const MAX_TRACKED = 10_000;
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
		// The interactive docs and their static files are public pages.
		if (route.url === "/docs" || route.url.startsWith("/docs/")) {
			route.config = { ...route.config, public: true };
		}
		const config = route.config ?? {};
		// Every documented route gets the auth requirement and the error
		// envelope for all 4xx and 5xx answers, in one place.
		if (route.schema && !route.schema.hide) {
			route.schema = {
				...route.schema,
				...(config.public ? {} : { security: [{ apiKey: [] }] }),
				response: {
					...(route.schema.response as object),
					"4xx": ErrorEnvelope,
					"5xx": ErrorEnvelope,
				},
			};
		}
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
		await audit(deps.pool, {
			workspaceId,
			actor,
			action: "auth.failed",
			target: req.routeOptions.url,
			result,
			requestId: req.id,
		});
		deps.logger?.warn(
			{ request_id: req.id, actor, route: req.routeOptions.url, result },
			"authentication failed",
		);
	};

	const failures = new Map<string, { count: number; resetAt: number }>();
	const throttled = (ip: string): number | null => {
		const entry = failures.get(ip);
		if (!entry) return null;
		if (Date.now() >= entry.resetAt) {
			failures.delete(ip);
			return null;
		}
		return entry.count >= MAX_FAILURES ? entry.resetAt : null;
	};
	const recordFailure = (ip: string) => {
		const now = Date.now();
		const entry = failures.get(ip);
		if (entry && now < entry.resetAt) {
			entry.count++;
			return;
		}
		if (failures.size >= MAX_TRACKED) failures.clear();
		failures.set(ip, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
	};

	app.addHook("onRequest", async (req, reply) => {
		const config = req.routeOptions.config;
		// Unknown routes fall through to the 404 handler.
		if (req.routeOptions.url === undefined || config.public) return;

		const blockedUntil = throttled(req.ip);
		if (blockedUntil !== null) {
			throw new ApiError(
				"RATE_LIMITED",
				"too many failed attempts; slow down",
				{
					retryAfterSeconds: Math.max(
						1,
						Math.ceil((blockedUntil - Date.now()) / 1000),
					),
				},
			);
		}

		const header = req.headers.authorization;
		const identity = await authenticate(deps.pool, header);
		if (!identity) {
			recordFailure(req.ip);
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
