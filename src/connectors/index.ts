import type { SourceKind } from "../db/repo.js";
import type { HttpRequest } from "../http/client.js";
import type { Logger } from "../log.js";
import { createGithubConnector } from "./github.js";
import type { Connector } from "./types.js";

export type Connectors = Partial<Record<SourceKind, Connector<unknown>>>;

export function createConnectors(deps: {
	request: HttpRequest;
	logger?: Logger;
}): Connectors {
	return {
		github: createGithubConnector(deps) as Connector<unknown>,
	};
}
