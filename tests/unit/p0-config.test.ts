import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const base = {
	DATABASE_URL: "postgres://hub:s3cret-db-pass@127.0.0.1:5432/hub",
	HUB_ENCRYPTION_KEYS: `k1:${KEY}`,
};

describe("p0 config", () => {
	it("applies defaults when only required vars are set", () => {
		const c = loadConfig(base);
		expect(c.port).toBe(8080);
		expect(c.roles).toEqual(["api", "worker", "mcp"]);
		expect(c.logLevel).toBe("info");
		expect(c.publicUrl).toBe("http://localhost:8080");
		expect(c.crawlAllowlist).toBe("config/crawl-allowlist.json");
	});

	it.each(["DATABASE_URL", "HUB_ENCRYPTION_KEYS"])("requires %s", (name) => {
		expect(() => loadConfig({ ...base, [name]: undefined })).toThrow(name);
	});

	it("rejects unknown HUB_* variables", () => {
		expect(() => loadConfig({ ...base, HUB_PROT: "9000" })).toThrow("HUB_PROT");
	});

	it("ignores variables outside the HUB_ namespace", () => {
		expect(() => loadConfig({ ...base, PATH: "/usr/bin" })).not.toThrow();
	});

	it("treats empty values (as in a copied .env.example) as unset", () => {
		const c = loadConfig({
			...base,
			HUB_PORT: "",
			GOOGLE_CLIENT_ID: "",
			GITHUB_WEBHOOK_SECRET: "",
			OTEL_EXPORTER_OTLP_ENDPOINT: "",
		});
		expect(c.port).toBe(8080);
		expect(c.googleClientId).toBeUndefined();
		expect(c.otelEndpoint).toBeUndefined();
		expect(c.secrets.githubWebhookSecret()).toBeUndefined();
		expect(() => loadConfig({ ...base, DATABASE_URL: "" })).toThrow(
			"DATABASE_URL",
		);
	});

	it("rejects invalid values", () => {
		expect(() => loadConfig({ ...base, HUB_PORT: "abc" })).toThrow("HUB_PORT");
		expect(() => loadConfig({ ...base, HUB_ROLES: "api,admin" })).toThrow(
			"HUB_ROLES",
		);
		expect(() =>
			loadConfig({ ...base, HUB_ENCRYPTION_KEYS: "k1:dG9vc2hvcnQ=" }),
		).toThrow("HUB_ENCRYPTION_KEYS");
	});

	it("is frozen", () => {
		expect(Object.isFrozen(loadConfig(base))).toBe(true);
	});

	it("never serialises secret values", () => {
		const c = loadConfig({
			...base,
			GOOGLE_CLIENT_SECRET: "g-secret-123",
			GITHUB_WEBHOOK_SECRET: "wh-secret-456",
		});
		const json = JSON.stringify(c);
		for (const s of ["s3cret-db-pass", KEY, "g-secret-123", "wh-secret-456"]) {
			expect(json).not.toContain(s);
		}
		expect(json).toContain("[redacted]");
		expect(c.secrets.githubWebhookSecret()).toBe("wh-secret-456");
	});
});
