import { randomBytes } from "node:crypto";
import type { OpenAPIV3_1 } from "openapi-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createKey } from "../../src/api/keys.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);

// Routes that serve the docs themselves rather than the API.
const isDocsRoute = (url: string) =>
	url === "/openapi.json" || url === "/docs" || url.startsWith("/docs/");

describe("p6 OpenAPI spec generated from the route schemas", () => {
	let db: TestDb;
	const app = () =>
		buildApp({
			pool: db.pool,
			cipher,
			publicUrl: "https://hub.example.test",
			googleClientId: "fixture-client.apps.googleusercontent.com",
			googleClientSecret: () => "fixture-secret",
		});

	async function spec(): Promise<OpenAPIV3_1.Document> {
		const res = await app().inject({ url: "/openapi.json" });
		expect(res.statusCode).toBe(200);
		return res.json();
	}

	beforeAll(async () => {
		db = await createTestDb("openapi");
		await migrate(db.url, "up");
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A')",
		);
	});

	afterAll(async () => {
		await db?.drop();
	});

	it("serves an OpenAPI 3.1 document without a key, with bearer API-key auth", async () => {
		const doc = await spec();
		expect(doc.openapi).toMatch(/^3\.1\./);
		expect(doc.info.title).toBe("mcp-integration-hub API");
		expect(doc.components?.securitySchemes?.apiKey).toMatchObject({
			type: "http",
			scheme: "bearer",
		});
	});

	it("documents every route: a success schema, error responses, and auth unless public", async () => {
		const a = app();
		await a.ready();
		const doc = (
			await a.inject({ url: "/openapi.json" })
		).json() as OpenAPIV3_1.Document;
		const routes = a.routeTable.filter(
			(r) => r.method !== "HEAD" && !isDocsRoute(r.url),
		);
		expect(routes.length).toBeGreaterThanOrEqual(9);
		for (const route of routes) {
			const name = `${route.method} ${route.url}`;
			const path = route.url.replace(/:(\w+)/g, "{$1}");
			const op = (
				doc.paths?.[path] as
					| Record<string, OpenAPIV3_1.OperationObject>
					| undefined
			)?.[route.method.toLowerCase()];
			expect(op, `${name} is in the spec`).toBeDefined();
			const codes = Object.keys(op?.responses ?? {});
			expect(
				codes.some((c) => /^2\d\d$/.test(c)),
				`${name} has a success response`,
			).toBe(true);
			expect(codes, `${name} documents 4XX`).toContain("4XX");
			expect(codes, `${name} documents 5XX`).toContain("5XX");
			const success = op?.responses?.[
				codes.find((c) => /^2\d\d$/.test(c)) as string
			] as OpenAPIV3_1.ResponseObject | undefined;
			expect(
				success?.content?.["application/json"]?.schema,
				`${name} success schema`,
			).toBeDefined();
			if (route.public) {
				expect(op?.security ?? [], `${name} is public`).toEqual([]);
			} else {
				expect(op?.security, `${name} needs a key`).toEqual([{ apiKey: [] }]);
			}
		}
	});

	it("puts the real constraints in the spec", async () => {
		const doc = await spec();
		const paths = (doc.paths ?? {}) as Record<
			string,
			Record<string, OpenAPIV3_1.OperationObject>
		>;
		const items = paths["/v1/items"]?.get;
		const params = (items?.parameters ?? []) as OpenAPIV3_1.ParameterObject[];
		const limit = params.find((p) => p.name === "limit");
		expect(limit?.in).toBe("query");
		expect(limit?.schema).toMatchObject({ maximum: 100, minimum: 1 });
		const fourXX = items?.responses?.["4XX"] as
			| OpenAPIV3_1.ResponseObject
			| undefined;
		const schema = fourXX?.content?.["application/json"]?.schema as
			| OpenAPIV3_1.SchemaObject
			| undefined;
		expect(JSON.stringify(schema?.properties?.error)).toContain("RATE_LIMITED");
	});

	it("keeps validation errors in the envelope, with field details", async () => {
		const { key } = await createKey(db.pool, "ws_a", ["read"]);
		const res = await app().inject({
			url: "/v1/items?limit=500",
			headers: { authorization: `Bearer ${key}` },
		});
		expect(res.statusCode).toBe(422);
		expect(res.json()).toMatchObject({
			ok: false,
			error: { code: "VALIDATION_ERROR", details: [{ path: "limit" }] },
		});
	});

	it("renders /docs without a key, under a CSP that allows only its own resources", async () => {
		const a = app();
		const page = await a.inject({ url: "/docs/" });
		expect(page.statusCode).toBe(200);
		expect(page.headers["content-type"]).toMatch(/text\/html/);
		expect(page.body).toContain("swagger-ui");
		const csp = String(page.headers["content-security-policy"]);
		expect(csp).toContain("default-src 'self'");
		expect(csp).not.toContain("unsafe-eval");
		// Nothing about the API is sent to Swagger's online validator.
		expect(csp).not.toContain("validator.swagger.io");
		const init = await a.inject({ url: "/docs/static/swagger-initializer.js" });
		expect(init.body).toContain('"validatorUrl":null');
		const asset = await a.inject({ url: "/docs/static/swagger-ui-bundle.js" });
		expect(asset.statusCode).toBe(200);
	});
});
