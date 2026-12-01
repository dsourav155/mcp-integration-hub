import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { createCipher } from "./core/crypto.js";
import { rotateCredentials } from "./db/credentials.js";
import { createPool } from "./db/pool.js";
import {
	createBoss,
	ensureQueues,
	listDead,
	replayDead,
} from "./queue/boss.js";

const USAGE = `usage: cli <command>

commands:
  rotate-credentials   re-encrypt every stored credential with the first key in HUB_ENCRYPTION_KEYS
  dead list            list jobs that failed every retry
  dead replay <id>     send one dead job back to its original queue`;

type Env = Record<string, string | undefined>;
type Print = (line: string) => void;

export async function main(
	argv: readonly string[],
	env: Env,
	print: Print = console.log,
): Promise<number> {
	const [command, sub, arg] = argv;
	if (command === "rotate-credentials") return rotate(env, print);
	if (command === "dead" && sub === "list") return dead(env, print);
	if (command === "dead" && sub === "replay" && arg)
		return dead(env, print, arg);
	print(USAGE);
	return 2;
}

async function rotate(env: Env, print: Print): Promise<number> {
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

async function dead(env: Env, print: Print, replayId?: string) {
	const config = loadConfig(env);
	const boss = createBoss(config.secrets.databaseUrl());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		await boss.start();
		await ensureQueues(boss);
		if (replayId === undefined) {
			for (const job of await listDead(boss)) {
				print(`${job.id}  ${job.queue}  ${JSON.stringify(job.data)}`);
			}
			return 0;
		}
		if (await replayDead(boss, pool, replayId)) {
			print(`replayed ${replayId}`);
			return 0;
		}
		print(`no dead job with id ${replayId}`);
		return 1;
	} finally {
		await boss.stop({ graceful: false });
		await pool.end();
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main(process.argv.slice(2), process.env);
}
