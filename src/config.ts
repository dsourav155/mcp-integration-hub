import { z } from "zod";

const ROLES = ["api", "worker", "mcp"] as const;
const LOG_LEVELS = [
	"fatal",
	"error",
	"warn",
	"info",
	"debug",
	"trace",
] as const;

const KNOWN_HUB_VARS = new Set([
	"HUB_MCP_KEY",
	"HUB_MCP_ORIGINS",
	"HUB_ROLES",
	"HUB_PORT",
	"HUB_LOG_LEVEL",
	"HUB_ENCRYPTION_KEYS",
	"HUB_PUBLIC_URL",
	"HUB_CRAWL_ALLOWLIST",
]);

const encryptionKeys = z
	.string()
	.min(1)
	.transform((raw, ctx) => {
		const keys: { kid: string; key: Buffer }[] = [];
		for (const part of raw.split(",")) {
			const [kid, b64] = part.trim().split(":");
			const key = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
			if (!kid || key.length !== 32) {
				ctx.addIssue({
					code: "custom",
					message: "each entry must be kid:<base64 of 32 bytes>",
				});
				return z.NEVER;
			}
			keys.push({ kid, key });
		}
		return keys;
	});

const schema = z.object({
	DATABASE_URL: z.url(),
	HUB_ROLES: z
		.string()
		.default(ROLES.join(","))
		.transform((s) => s.split(",").map((r) => r.trim()))
		.pipe(z.array(z.enum(ROLES)).min(1)),
	HUB_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
	HUB_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
	HUB_ENCRYPTION_KEYS: encryptionKeys,
	HUB_PUBLIC_URL: z.url().default("http://localhost:8080"),
	HUB_CRAWL_ALLOWLIST: z.string().min(1).default("config/crawl-allowlist.json"),
	GOOGLE_CLIENT_ID: z.string().optional(),
	GOOGLE_CLIENT_SECRET: z.string().optional(),
	GITHUB_WEBHOOK_SECRET: z.string().optional(),
	HUB_MCP_KEY: z.string().optional(),
	// Browser origins allowed to call /mcp, comma-separated (e.g. a local
	// MCP Inspector). Clients that send no Origin header are always allowed.
	HUB_MCP_ORIGINS: z
		.string()
		.default("")
		.transform((s) =>
			s
				.split(",")
				.map((o) => o.trim())
				.filter(Boolean),
		)
		.pipe(
			z.array(
				z
					.url()
					.refine(
						(u) => URL.canParse(u) && new URL(u).origin === u,
						"must be an origin like https://host:port",
					),
			),
		),
	OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
	// Set by the host on deploy (Render); shown on /health and the status page.
	RENDER_GIT_COMMIT: z
		.string()
		.regex(/^[0-9a-f]{7,40}$/)
		.optional(),
	NODE_ENV: z.string().optional(),
});

export type Role = (typeof ROLES)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];
export type EncryptionKey = { kid: string; key: Buffer };

export interface Config {
	readonly roles: readonly Role[];
	readonly port: number;
	readonly logLevel: LogLevel;
	readonly publicUrl: string;
	readonly crawlAllowlist: string;
	readonly mcpOrigins: readonly string[];
	readonly googleClientId: string | undefined;
	readonly otelEndpoint: string | undefined;
	/** Short commit hash of this build, or "dev". */
	readonly commit: string;
	readonly production: boolean;
	readonly secrets: {
		readonly databaseUrl: () => string;
		readonly encryptionKeys: () => readonly EncryptionKey[];
		readonly googleClientSecret: () => string | undefined;
		readonly githubWebhookSecret: () => string | undefined;
		/** The API key the stdio MCP server acts as. */
		readonly mcpKey: () => string | undefined;
	};
	toJSON(): Record<string, unknown>;
}

export class ConfigError extends Error {
	override name = "ConfigError";
}

const REDACTED = "[redacted]";

export function loadConfig(env: Record<string, string | undefined>): Config {
	const unknown = Object.keys(env).filter(
		(k) => k.startsWith("HUB_") && !KNOWN_HUB_VARS.has(k),
	);
	if (unknown.length > 0) {
		throw new ConfigError(`unknown config variable(s): ${unknown.join(", ")}`);
	}

	// An empty value (`NAME=` in a .env file) means "not set".
	const set = Object.fromEntries(
		Object.entries(env).filter(([, value]) => value !== ""),
	);
	const parsed = schema.safeParse(set);
	if (!parsed.success) {
		const problems = parsed.error.issues.map(
			(i) => `${i.path.join(".") || "config"}: ${i.message}`,
		);
		throw new ConfigError(`invalid config: ${problems.join("; ")}`);
	}
	const v = parsed.data;
	const production = v.NODE_ENV === "production";

	if (
		production &&
		new URL(v.DATABASE_URL).searchParams.get("sslmode") !== "require"
	) {
		throw new ConfigError(
			"invalid config: DATABASE_URL: sslmode=require is needed in production",
		);
	}

	const keys = Object.freeze(v.HUB_ENCRYPTION_KEYS);
	const config: Config = {
		roles: Object.freeze(v.HUB_ROLES),
		port: v.HUB_PORT,
		logLevel: v.HUB_LOG_LEVEL,
		publicUrl: v.HUB_PUBLIC_URL,
		crawlAllowlist: v.HUB_CRAWL_ALLOWLIST,
		mcpOrigins: Object.freeze(v.HUB_MCP_ORIGINS),
		googleClientId: v.GOOGLE_CLIENT_ID,
		otelEndpoint: v.OTEL_EXPORTER_OTLP_ENDPOINT,
		commit: v.RENDER_GIT_COMMIT?.slice(0, 12) ?? "dev",
		production,
		secrets: Object.freeze({
			databaseUrl: () => v.DATABASE_URL,
			encryptionKeys: () => keys,
			googleClientSecret: () => v.GOOGLE_CLIENT_SECRET,
			githubWebhookSecret: () => v.GITHUB_WEBHOOK_SECRET,
			mcpKey: () => v.HUB_MCP_KEY,
		}),
		toJSON() {
			return {
				roles: config.roles,
				port: config.port,
				logLevel: config.logLevel,
				publicUrl: config.publicUrl,
				crawlAllowlist: config.crawlAllowlist,
				mcpOrigins: config.mcpOrigins,
				googleClientId: config.googleClientId,
				otelEndpoint: config.otelEndpoint,
				commit: config.commit,
				production: config.production,
				secrets: {
					databaseUrl: REDACTED,
					encryptionKeys: keys.map((k) => ({ kid: k.kid, key: REDACTED })),
					googleClientSecret: v.GOOGLE_CLIENT_SECRET ? REDACTED : undefined,
					githubWebhookSecret: v.GITHUB_WEBHOOK_SECRET ? REDACTED : undefined,
					mcpKey: v.HUB_MCP_KEY ? REDACTED : undefined,
				},
			};
		},
	};
	return Object.freeze(config);
}
