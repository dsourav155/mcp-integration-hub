import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { createCipher } from "./core/crypto.js";
import { readSecret } from "./core/prompt.js";
import { rotateCredentials, saveCredential } from "./db/credentials.js";
import { createPool } from "./db/pool.js";
import { forWorkspace } from "./db/repo.js";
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
  dead replay <id>     send one dead job back to its original queue
  source add github --workspace <id> --repos <owner/name,...> [--account <login>]
                       connect GitHub repositories; the token is read from a hidden prompt`;

type Env = Record<string, string | undefined>;
type Print = (line: string) => void;
export interface Deps {
	readSecret?: (prompt: string) => Promise<string>;
}

export async function main(
	argv: readonly string[],
	env: Env,
	print: Print = console.log,
	deps: Deps = {},
): Promise<number> {
	const [command, sub, arg] = argv;
	if (command === "rotate-credentials") return rotate(env, print);
	if (command === "source" && sub === "add" && arg === "github")
		return addGithubSource(argv.slice(3), env, print, deps);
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

const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const GITHUB_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

const githubSourceArgs = z
	.object({
		workspace: z.string().min(1),
		repos: z
			.string()
			.transform((v) => v.split(",").map((r) => r.trim()))
			.pipe(z.array(z.string().regex(GITHUB_REPO)).min(1).max(10)),
		account: z.string().regex(GITHUB_LOGIN).optional(),
	})
	.strict();

async function addGithubSource(
	args: readonly string[],
	env: Env,
	print: Print,
	deps: Deps,
): Promise<number> {
	let parsed: z.infer<typeof githubSourceArgs>;
	try {
		const { values } = parseArgs({
			args: [...args],
			options: {
				workspace: { type: "string" },
				repos: { type: "string" },
				account: { type: "string" },
			},
			strict: true,
		});
		parsed = githubSourceArgs.parse(values);
	} catch {
		print(USAGE);
		return 2;
	}
	const { workspace, repos } = parsed;
	const account = parsed.account ?? repos[0]?.split("/")[0] ?? "";

	// Arguments are checked first, so a typo never costs a token entry.
	const ask =
		deps.readSecret ??
		((p: string) => readSecret(p, process.stdin, process.stderr));
	const token = await ask("GitHub token (input hidden): ");
	if (!/^\S{1,255}$/.test(token)) {
		print("the token must be a single word of at most 255 characters");
		return 2;
	}

	const config = loadConfig(env);
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const id = await forWorkspace(tx, workspace).createSource("github", {
			account,
			repos,
		});
		await saveCredential(tx, cipher, workspace, id, token);
		await tx.query(
			"INSERT INTO audit_log (workspace_id, actor, action, target, result) VALUES ($1, 'owner', 'source.connected', $2, 'ok')",
			[workspace, id],
		);
		await tx.query("COMMIT");
		print(`added source ${id} (github: ${repos.join(", ")})`);
		return 0;
	} catch (err) {
		await tx.query("ROLLBACK");
		const code = (err as { code?: string }).code;
		if (code === "23503") {
			print(`workspace ${workspace} not found`);
			return 1;
		}
		if (code === "23505") {
			print(`a github source for account ${account} already exists`);
			return 1;
		}
		throw err;
	} finally {
		tx.release();
		await pool.end();
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main(process.argv.slice(2), process.env);
}
