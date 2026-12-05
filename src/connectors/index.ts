import type { SourceKind } from "../db/repo.js";
import type { HttpRequest } from "../http/client.js";
import type { Logger } from "../log.js";
import { createGoogleTokens } from "../oauth/google.js";
import { createGcalConnector } from "./gcal.js";
import { createGithubConnector } from "./github.js";
import type { Connector } from "./types.js";

export type Connectors = Partial<Record<SourceKind, Connector<unknown>>>;

// The calendar connector is registered only when a Google OAuth client is
// configured; without one there is nothing to refresh tokens with.
export function createConnectors(deps: {
	request: HttpRequest;
	logger?: Logger;
	google?: { clientId?: string; clientSecret?: string };
}): Connectors {
	const connectors: Connectors = {
		github: createGithubConnector(deps) as Connector<unknown>,
	};
	const { clientId, clientSecret } = deps.google ?? {};
	if (clientId && clientSecret) {
		connectors.gcal = createGcalConnector({
			...deps,
			accessToken: createGoogleTokens({ ...deps, clientId, clientSecret }),
		}) as Connector<unknown>;
	}
	return connectors;
}
