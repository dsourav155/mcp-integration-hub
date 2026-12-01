import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { createConnectors } from "./connectors/index.js";
import { createCipher } from "./core/crypto.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { createHttpClient } from "./http/client.js";
import { createLogger } from "./log.js";
import { createBoss } from "./queue/boss.js";
import { startWorker } from "./worker.js";

// Starts the roles in HUB_ROLES in one process. Only the worker role exists
// so far; api and mcp are accepted and started once they're built.
export async function start(
	env: Record<string, string | undefined>,
): Promise<() => Promise<void>> {
	const config = loadConfig(env);
	const logger = createLogger({ level: config.logLevel });
	const databaseUrl = config.secrets.databaseUrl();
	await migrate(databaseUrl, "up");

	const pool = createPool(databaseUrl);
	const boss = createBoss(databaseUrl, (err) =>
		logger.error({ error: err.name }, "queue error"),
	);
	await boss.start();

	const stops: (() => Promise<void>)[] = [];
	if (config.roles.includes("worker")) {
		const worker = await startWorker({
			pool,
			boss,
			cipher: createCipher(config.secrets.encryptionKeys()),
			connectors: createConnectors({
				request: createHttpClient({ logger }),
				logger,
			}),
			logger,
		});
		stops.push(() => worker.stop());
	}
	logger.info({ roles: config.roles }, "started");

	return async () => {
		for (const stop of stops) await stop();
		await boss.stop({ graceful: true });
		await pool.end();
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
