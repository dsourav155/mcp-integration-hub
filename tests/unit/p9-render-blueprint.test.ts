import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "../../src/config.js";

type EnvVar = { key: string; value?: string; sync?: boolean };
type Service = {
	type: string;
	name: string;
	runtime: string;
	plan: string;
	region: string;
	branch?: string;
	rootDir?: string;
	dockerfilePath?: string;
	dockerContext?: string;
	healthCheckPath?: string;
	autoDeployTrigger?: string;
	envVars: EnvVar[];
};

const blueprint = parse(readFileSync("render.yaml", "utf8")) as {
	services: Service[];
};
const service = (name: string) => {
	const s = blueprint.services.find((x) => x.name === name);
	if (!s) throw new Error(`no service ${name}`);
	return s;
};
const keys = (s: Service) => s.envVars.map((e) => e.key).sort();
const value = (s: Service, key: string) =>
	s.envVars.find((e) => e.key === key)?.value;

// Values that may sit in a public file. Everything else is entered in the
// dashboard and never written here.
const PUBLIC = new Set(["PORT", "HUB_PORT", "HUB_LOG_LEVEL"]);

describe("p9 Render blueprint", () => {
	it("has two free Docker web services in the database's region, deployed by hand", () => {
		expect(blueprint.services.map((s) => s.name).sort()).toEqual([
			"hub",
			"ingress",
		]);
		for (const s of blueprint.services) {
			expect(s).toMatchObject({
				type: "web",
				runtime: "docker",
				plan: "free",
				region: "virginia",
				branch: "main",
				autoDeployTrigger: "off",
			});
		}
	});

	it("keeps every secret out of the file", () => {
		for (const s of blueprint.services) {
			for (const e of s.envVars) {
				if (PUBLIC.has(e.key)) {
					expect(typeof e.value, `${s.name} ${e.key}`).toBe("string");
					expect(e.sync, `${s.name} ${e.key}`).toBeUndefined();
				} else {
					expect(e, `${s.name} ${e.key}`).toEqual({ key: e.key, sync: false });
				}
			}
		}
	});

	it("runs the hub from the root Dockerfile and probes /health on the port it listens on", () => {
		const hub = service("hub");
		expect(hub.dockerfilePath).toBe("./Dockerfile");
		expect(hub.healthCheckPath).toBe("/health");
		expect(keys(hub)).toEqual([
			"DATABASE_URL",
			"GOOGLE_CLIENT_ID",
			"GOOGLE_CLIENT_SECRET",
			"HUB_ENCRYPTION_KEYS",
			"HUB_LOG_LEVEL",
			"HUB_PORT",
			"HUB_PUBLIC_URL",
			"PORT",
		]);
		// The platform routes to PORT; the hub listens on HUB_PORT.
		expect(value(hub, "HUB_PORT")).toBe(value(hub, "PORT"));
	});

	it("gives the hub settings its config accepts in production", () => {
		const hub = service("hub");
		const env: Record<string, string> = {
			NODE_ENV: "production",
			DATABASE_URL: "postgres://u:p@db.example.com/hub?sslmode=require",
			HUB_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32).toString("base64")}`,
			HUB_PUBLIC_URL: "https://hub.example.com",
		};
		for (const e of hub.envVars) {
			if (e.value !== undefined) env[e.key] = e.value;
		}
		const config = loadConfig(env);
		expect(config.port).toBe(Number(value(hub, "PORT")));
		expect(config.roles).toEqual(["api", "worker", "mcp"]);
	});

	it("runs the intake from ingress/ and probes /healthz", () => {
		const ingress = service("ingress");
		expect(ingress).toMatchObject({
			rootDir: "ingress",
			dockerfilePath: "./Dockerfile",
			dockerContext: ".",
			healthCheckPath: "/healthz",
		});
		expect(keys(ingress)).toEqual([
			"DATABASE_URL",
			"GITHUB_WEBHOOK_SECRET",
			"PORT",
			"WEBHOOK_TEST_SECRET",
		]);
	});
});
