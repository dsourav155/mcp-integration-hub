import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { createCipher } from "./core/crypto.js";
import { rotateCredentials } from "./db/credentials.js";
import { createPool } from "./db/pool.js";

const USAGE = `usage: cli <command>

commands:
  rotate-credentials   re-encrypt every stored credential with the first key in HUB_ENCRYPTION_KEYS`;

export async function main(
	argv: readonly string[],
	env: Record<string, string | undefined>,
	print: (line: string) => void = console.log,
): Promise<number> {
	const [command] = argv;
	if (command !== "rotate-credentials") {
		print(USAGE);
		return 2;
	}
	const config = loadConfig(env);
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const n = await rotateCredentials(pool, cipher);
		print(`re-encrypted ${n} credential(s) with key ${cipher.activeKid}`);
		return 0;
	} finally {
		await pool.end();
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main(process.argv.slice(2), process.env);
}
