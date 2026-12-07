import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createMcpServer } from "../../src/mcp/server.js";

const guide = readFileSync("docs/mcp-clients.md", "utf8");
const readme = readFileSync("README.md", "utf8");
const example = readFileSync(".env.example", "utf8");

describe("p7 MCP client guide", () => {
	it("documents exactly the tools the server offers", async () => {
		const server = createMcpServer({
			pool: {} as pg.Pool,
			identity: {
				keyId: "k",
				workspaceId: "ws",
				scopes: ["read"],
				prefix: "docs0001",
			},
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(b);
		const client = new Client({ name: "docs", version: "1" });
		await client.connect(a);
		const { tools } = await client.listTools();
		await client.close();
		const documented = [...guide.matchAll(/^\| `([a-z_]+)` +\|/gm)].map(
			(m) => m[1],
		);
		expect(documented.sort()).toEqual(tools.map((t) => t.name).sort());
	});

	it("uses placeholders, never a real-looking key", () => {
		for (const [name, text] of [
			["guide", guide],
			["README", readme],
			[".env.example", example],
		]) {
			expect(text, name).not.toMatch(/hub_[0-9A-Za-z]{8}_[0-9A-Za-z]{32}/);
		}
		expect(guide).toContain("hub_xxxxxxxx_");
	});

	it("names only config variables the hub accepts", () => {
		const named = new Set(guide.match(/\bHUB_[A-Z_]+\b/g));
		expect(named.size).toBeGreaterThan(0);
		for (const name of named) {
			// An unknown HUB_ variable makes the config refuse to load.
			expect(
				() =>
					loadConfig({
						DATABASE_URL: "postgres://u:p@localhost:5432/db",
						HUB_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32).toString("base64")}`,
						[name]: name === "HUB_MCP_ORIGINS" ? "http://localhost:6274" : "",
					}),
				name,
			).not.toThrow(/unknown config variable/);
		}
	});

	it("covers both transports and the things that went wrong in practice", () => {
		expect(guide).toMatch(/dist\/mcp\/stdio\.js/);
		expect(guide).toMatch(/--env-file/);
		expect(guide).toMatch(/http:\/\/localhost:8080\/mcp/);
		expect(guide).toMatch(/Authorization: Bearer/);
		expect(guide).toMatch(/HUB_MCP_ORIGINS/);
		expect(guide).toMatch(/EBADDEVENGINES/);
		expect(guide).toMatch(/process\.execPath/);
		expect(readme).toContain("docs/mcp-clients.md");
		expect(example).toMatch(/^HUB_MCP_ORIGINS=/m);
	});
});
