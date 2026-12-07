import { createHmac, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildApp } from "./api/app.js";
import { loadConfig } from "./config.js";
import { loadAllowList } from "./connectors/crawl/allowlist.js";
import { createConnectors } from "./connectors/index.js";
import { createCipher } from "./core/crypto.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { createHttpClient } from "./http/client.js";
import { createLogger } from "./log.js";
import { setQueueStats } from "./obs/metrics.js";
import { stopTracing } from "./obs/tracing.js";
import { createBoss, queueStats, syncEnqueuer } from "./queue/boss.js";
import { startWorker } from "./worker.js";

// Starts the roles in HUB_ROLES in one process. api and mcp share one HTTP
// server: api serves the REST routes, mcp adds MCP over HTTP at /mcp.
export async function start(
	env: Record<string, string | undefined>,
): Promise<() => Promise<void>> {
	const config = loadConfig(env);
	const logger = createLogger({ level: config.logLevel });
	const databaseUrl = config.secrets.databaseUrl();
	await migrate(databaseUrl, "up");

	const pool = createPool(databaseUrl, (err) =>
		logger.warn({ error: err.name }, "database connection lost"),
	);
	const boss = createBoss(databaseUrl, (err) =>
		logger.error({ error: err.name }, "queue error"),
	);
	await boss.start();
	let queueUp = true;
	setQueueStats(queueStats(boss));

	const cipher = createCipher(config.secrets.encryptionKeys());
	const stops: (() => Promise<void>)[] = [];
	if (config.roles.includes("worker")) {
		const worker = await startWorker({
			pool,
			boss,
			cipher,
			connectors: createConnectors({
				request: createHttpClient({ logger }),
				logger,
				google: {
					clientId: config.googleClientId,
					clientSecret: config.secrets.googleClientSecret(),
				},
				crawlAllowList: loadAllowList(),
			}),
			logger,
		});
		stops.push(() => worker.stop());
	}
	if (config.roles.includes("api") || config.roles.includes("mcp")) {
		const app = buildApp({
			pool,
			cipher,
			publicUrl: config.publicUrl,
			googleClientId: config.googleClientId,
			googleClientSecret: config.secrets.googleClientSecret,
			// Derived from the active encryption key: no extra secret to manage.
			cursorSecret: createHmac(
				"sha256",
				config.secrets.encryptionKeys()[0]?.key ?? randomBytes(32),
			)
				.update("hub pagination cursor v1")
				.digest(),
			enqueueSync: syncEnqueuer(boss, "api"),
			status: {
				roles: config.roles,
				commit: config.commit,
				queueReady: () => queueUp,
			},
			mcp: config.roles.includes("mcp")
				? { allowedOrigins: config.mcpOrigins }
				: undefined,
			request: createHttpClient({ logger }),
			logger,
		});
		// Reachable from outside only in production (behind the host's proxy).
		const host = config.production ? "0.0.0.0" : "127.0.0.1";
		await app.listen({ port: config.port, host });
		logger.info({ host, port: config.port }, "api listening");
		stops.unshift(() => app.close());
	}
	logger.info({ roles: config.roles }, "started");

	return async () => {
		for (const stop of stops) await stop();
		queueUp = false;
		await boss.stop({ graceful: true });
		await pool.end();
		await stopTracing();
		logger.info("stopped");
	};
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const stop = await start(process.env);
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => {
			stop().then(
				() => process.exit(0),
				() => process.exit(1),
			);
		});
	}
}
