// The real worker as its own process, for the chaos suite to kill. It is
// started the way the service starts its worker role, from the compiled
// build (`make build`), except that requests for https://api.github.com go
// to the local fake named in CHAOS_GITHUB_URL. Prints "worker ready" once
// it is taking jobs.
import { loadConfig } from "../../dist/config.js";
import { createConnectors } from "../../dist/connectors/index.js";
import { createCipher } from "../../dist/core/crypto.js";
import { createPool } from "../../dist/db/pool.js";
import { createHttpClient } from "../../dist/http/client.js";
import { createLogger } from "../../dist/log.js";
import { createBoss } from "../../dist/queue/boss.js";
import { startWorker } from "../../dist/worker.js";

const fake = process.env.CHAOS_GITHUB_URL;
if (!fake?.startsWith("http://127.0.0.1:")) {
	throw new Error("CHAOS_GITHUB_URL must be a local fake");
}
const { CHAOS_GITHUB_URL: _, ...env } = process.env;
const config = loadConfig(env);
const logger = createLogger({ level: config.logLevel });
const databaseUrl = config.secrets.databaseUrl();

const pool = createPool(databaseUrl, (err) =>
	logger.warn({ error: err.name }, "database connection lost"),
);
const boss = createBoss(databaseUrl, (err) =>
	logger.error({ error: err.name }, "queue error"),
);
await boss.start();

const http = createHttpClient({ logger });
const request = (url, options) =>
	http(url.replace(/^https:\/\/api\.github\.com(?=\/)/, fake), options);

await startWorker({
	pool,
	boss,
	cipher: createCipher(config.secrets.encryptionKeys()),
	connectors: createConnectors({ request, logger }),
	logger,
	pollingIntervalSeconds: 0.5,
});
process.stdout.write("worker ready\n");
