import { readFileSync } from "node:fs";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll } from "vitest";

const FIXTURES = new URL("../fixtures/", import.meta.url);

export function fixtureText(path: string): string {
	return readFileSync(new URL(path, FIXTURES), "utf8");
}

export function fixtureJson<T = unknown>(path: string): T {
	return JSON.parse(fixtureText(path)) as T;
}

/**
 * Starts a mock HTTP server for the current test file. Any request without a
 * matching handler fails the test, so tests can never reach a real provider.
 */
export function useMockServer() {
	const server = setupServer();
	beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
	afterEach(() => server.resetHandlers());
	afterAll(() => server.close());
	return server;
}
