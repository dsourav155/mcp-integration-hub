import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
	assertScopes,
	createKey,
	listKeys,
	revokeKey,
	type Scope,
} from "./api/keys.js";
import { loadConfig } from "./config.js";
import { loadAllowList } from "./connectors/crawl/allowlist.js";
import { GITHUB_LOGIN, GITHUB_REPO } from "./connectors/github.js";
import { createConnectors } from "./connectors/index.js";
import { runSync, safeErrorMessage } from "./connectors/run.js";
import { createCipher } from "./core/crypto.js";
import { newId } from "./core/ids.js";
import { readSecret } from "./core/prompt.js";
import { audit } from "./db/audit.js";
import { rotateCredentials, saveCredential } from "./db/credentials.js";
import { createPool } from "./db/pool.js";
import { forWorkspace } from "./db/repo.js";
import { findSource } from "./db/system.js";
import { createHttpClient, RateLimited } from "./http/client.js";
import { startGoogleConsent } from "./oauth/google.js";
import {
	createBoss,
	ensureQueues,
	listDead,
	replayDead,
} from "./queue/boss.js";
import { removeSource } from "./sources/remove.js";

const USAGE = `usage: cli <command>

commands:
  rotate-credentials   re-encrypt every stored credential with the first key in HUB_ENCRYPTION_KEYS
  dead list            list jobs that failed every retry
  dead replay <id>     send one dead job back to its original queue
  sync <source-id>     run one sync now and print what changed
  source add github --workspace <id> --repos <owner/name,...> [--account <login>]
                       connect GitHub repositories; the token is read from a hidden prompt
  source add crawl --workspace <id>
                       crawl the public feeds and pages listed in config/crawl-allowlist.json
  source reconnect <id> --workspace <id>
                       give a GitHub source a new token (after a revoke or leak), keeping its data
  source delete <id> --workspace <id> --yes
                       delete a source and all its data, and revoke Google access
  workspace create <name>
                       create a workspace and print its id
  key create <workspace> --scopes read,sync,admin
                       create an API key; it is printed once and never stored
  key list <workspace> list a workspace's keys by prefix
  key revoke <prefix>  revoke a key; its next request is refused
  connect google --workspace <id>
                       print the Google consent link (valid 10 minutes) to connect a calendar`;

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
	if (command === "sync" && sub && argv.length === 2)
		return syncNow(sub, env, print);
	if (command === "source" && sub === "add" && arg === "github")
		return addGithubSource(argv.slice(3), env, print, deps);
	if (command === "source" && sub === "add" && arg === "crawl")
		return addCrawlSource(argv.slice(3), env, print);
	if (command === "source" && sub === "reconnect" && arg)
		return reconnectSource(arg, argv.slice(3), env, print, deps);
	if (command === "source" && sub === "delete" && arg)
		return deleteSource(arg, argv.slice(3), env, print);
	if (command === "workspace" && sub === "create" && argv.length === 3)
		return createWorkspace(arg ?? "", env, print);
	if (command === "key" && sub === "create" && arg)
		return createApiKey(arg, argv.slice(3), env, print);
	if (command === "key" && sub === "list" && arg && argv.length === 3)
		return listApiKeys(arg, env, print);
	if (command === "key" && sub === "revoke" && arg && argv.length === 3)
		return revokeApiKey(arg, env, print);
	if (command === "connect" && sub === "google")
		return connectGoogle(argv.slice(2), env, print);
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

// Runs in this process, not through the queue, so the result and timing can
// be read straight away (first live syncs, debugging).
async function syncNow(
	sourceId: string,
	env: Env,
	print: Print,
): Promise<number> {
	const config = loadConfig(env);
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const source = await findSource(pool, sourceId);
		const connector =
			source &&
			createConnectors({
				request: createHttpClient(),
				google: {
					clientId: config.googleClientId,
					clientSecret: config.secrets.googleClientSecret(),
				},
				crawlAllowList: loadAllowList(),
			})[source.kind];
		if (!source || !connector) {
			print(`source ${sourceId} not found`);
			return 1;
		}
		const started = Date.now();
		try {
			const r = await runSync({
				pool,
				cipher,
				workspaceId: source.workspaceId,
				sourceId,
				connector,
			});
			print(
				`synced ${sourceId}: ${r.created} created, ${r.updated} updated, ${r.deleted} deleted in ${Date.now() - started} ms`,
			);
			return 0;
		} catch (err) {
			if (err instanceof RateLimited) {
				print(`rate limited: try again after ${err.retryAt.toISOString()}`);
				return 1;
			}
			print(`sync failed: ${safeErrorMessage(err, [])}`);
			return 1;
		}
	} finally {
		await pool.end();
	}
}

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
		await audit(tx, {
			workspaceId: workspace,
			actor: "owner",
			action: "source.connected",
			target: id,
			result: "ok",
		});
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

// A revoked or leaked token is replaced in place: the source keeps its items,
// cursor and history, and leaves needs_reconnect so it syncs again.
async function reconnectSource(
	sourceId: string,
	args: readonly string[],
	env: Env,
	print: Print,
	deps: Deps,
): Promise<number> {
	let workspace: string;
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { workspace: { type: "string" } },
			strict: true,
		});
		workspace = z.string().min(1).parse(values.workspace);
	} catch {
		print(USAGE);
		return 2;
	}

	const config = loadConfig(env);
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		// The source is checked first, so a typo never costs a token entry.
		const source = await forWorkspace(pool, workspace).getSource(sourceId);
		if (!source) {
			print(`source ${sourceId} not found`);
			return 1;
		}
		if (source.kind !== "github") {
			print(
				"only GitHub sources take a token; reconnect a calendar with `connect google`",
			);
			return 1;
		}
		const ask =
			deps.readSecret ??
			((p: string) => readSecret(p, process.stdin, process.stderr));
		const token = await ask("New GitHub token (input hidden): ");
		if (!/^\S{1,255}$/.test(token)) {
			print("the token must be a single word of at most 255 characters");
			return 2;
		}

		const tx = await pool.connect();
		try {
			await tx.query("BEGIN");
			await saveCredential(tx, cipher, workspace, sourceId, token);
			await tx.query(
				`UPDATE sources SET status = 'new', last_error = NULL
				 WHERE workspace_id = $1 AND id = $2`,
				[workspace, sourceId],
			);
			await audit(tx, {
				workspaceId: workspace,
				actor: "owner",
				action: "source.connected",
				target: sourceId,
				result: "ok",
			});
			await tx.query("COMMIT");
		} catch (err) {
			await tx.query("ROLLBACK");
			throw err;
		} finally {
			tx.release();
		}
		const repos = (source.settings.repos as string[] | undefined) ?? [];
		print(`reconnected source ${sourceId} (github: ${repos.join(", ")})`);
		return 0;
	} finally {
		await pool.end();
	}
}

async function deleteSource(
	sourceId: string,
	args: readonly string[],
	env: Env,
	print: Print,
): Promise<number> {
	let workspace: string;
	let yes: boolean;
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { workspace: { type: "string" }, yes: { type: "boolean" } },
			strict: true,
		});
		workspace = z.string().min(1).parse(values.workspace);
		yes = values.yes === true;
	} catch {
		print(USAGE);
		return 2;
	}
	if (!yes) {
		print(
			`this permanently deletes source ${sourceId} and all its data; add --yes to confirm`,
		);
		return 2;
	}

	const config = loadConfig(env);
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const purged = await removeSource(
			{ pool, cipher, request: createHttpClient() },
			workspace,
			sourceId,
		);
		if (!purged) {
			print(`source ${sourceId} not found`);
			return 1;
		}
		print(
			`deleted source ${sourceId} (${purged.kind}): ${purged.items} items, ${purged.changes} changes`,
		);
		if (purged.kind === "gcal") {
			print(
				purged.googleRevoked
					? "Google access revoked"
					: "could not revoke Google access; remove it at https://myaccount.google.com/permissions",
			);
		}
		if (purged.kind === "github") {
			print(
				"also delete the token on GitHub: https://github.com/settings/personal-access-tokens",
			);
		}
		return 0;
	} finally {
		await pool.end();
	}
}

async function connectGoogle(
	args: readonly string[],
	env: Env,
	print: Print,
): Promise<number> {
	let workspace: string;
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { workspace: { type: "string" } },
			strict: true,
		});
		workspace = z.string().min(1).parse(values.workspace);
	} catch {
		print(USAGE);
		return 2;
	}

	const config = loadConfig(env);
	if (!config.googleClientId) {
		print(
			"Google is not configured: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET",
		);
		return 1;
	}
	const cipher = createCipher(config.secrets.encryptionKeys());
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const url = await startGoogleConsent(pool, cipher, workspace, {
			clientId: config.googleClientId,
			publicUrl: config.publicUrl,
		});
		print(
			`open this link within 10 minutes to connect Google Calendar:\n${url}`,
		);
		return 0;
	} catch (err) {
		if ((err as { code?: string }).code === "23503") {
			print(`workspace ${workspace} not found`);
			return 1;
		}
		throw err;
	} finally {
		await pool.end();
	}
}

async function addCrawlSource(
	args: readonly string[],
	env: Env,
	print: Print,
): Promise<number> {
	let workspace: string;
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { workspace: { type: "string" } },
			strict: true,
		});
		workspace = z.string().min(1).parse(values.workspace);
	} catch {
		print(USAGE);
		return 2;
	}
	const config = loadConfig(env);
	const pool = createPool(config.secrets.databaseUrl());
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const id = await forWorkspace(tx, workspace).createSource("crawl", {});
		await audit(tx, {
			workspaceId: workspace,
			actor: "owner",
			action: "source.connected",
			target: id,
			result: "ok",
		});
		await tx.query("COMMIT");
		print(`added source ${id} (crawl)`);
		return 0;
	} catch (err) {
		await tx.query("ROLLBACK");
		const code = (err as { code?: string }).code;
		if (code === "23503") {
			print(`workspace ${workspace} not found`);
			return 1;
		}
		if (code === "23505") {
			print(`a crawl source already exists in workspace ${workspace}`);
			return 1;
		}
		throw err;
	} finally {
		tx.release();
		await pool.end();
	}
}

async function createWorkspace(
	name: string,
	env: Env,
	print: Print,
): Promise<number> {
	const trimmed = name.trim();
	if (trimmed === "" || trimmed.length > 100) {
		print("the workspace name must be 1 to 100 characters");
		return 2;
	}
	const config = loadConfig(env);
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const id = `ws_${newId()}`;
		await pool.query("INSERT INTO workspaces (id, name) VALUES ($1, $2)", [
			id,
			trimmed,
		]);
		print(`created workspace ${id} (${trimmed})`);
		return 0;
	} finally {
		await pool.end();
	}
}

async function createApiKey(
	workspace: string,
	args: readonly string[],
	env: Env,
	print: Print,
): Promise<number> {
	let scopes: Scope[];
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { scopes: { type: "string" } },
			strict: true,
		});
		const list = (values.scopes ?? "").split(",").map((s) => s.trim());
		assertScopes(list);
		scopes = list;
	} catch (err) {
		print(
			(err as Error).message.startsWith("scopes")
				? (err as Error).message
				: USAGE,
		);
		return 2;
	}
	const config = loadConfig(env);
	const pool = createPool(config.secrets.databaseUrl());
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const { key, prefix } = await createKey(tx, workspace, scopes);
		await audit(tx, {
			workspaceId: workspace,
			actor: "owner",
			action: "key.created",
			target: prefix,
			result: "ok",
		});
		await tx.query("COMMIT");
		print(`created key ${prefix} (${scopes.join(",")}) for ${workspace}`);
		print(key);
		print("This key is shown once and is not stored. Keep it somewhere safe.");
		return 0;
	} catch (err) {
		await tx.query("ROLLBACK");
		if ((err as { code?: string }).code === "23503") {
			print(`workspace ${workspace} not found`);
			return 1;
		}
		throw err;
	} finally {
		tx.release();
		await pool.end();
	}
}

async function listApiKeys(
	workspace: string,
	env: Env,
	print: Print,
): Promise<number> {
	const config = loadConfig(env);
	const pool = createPool(config.secrets.databaseUrl());
	try {
		const keys = await listKeys(pool, workspace);
		if (keys.length === 0) print(`no keys in ${workspace}`);
		for (const k of keys) {
			const state = k.revokedAt
				? `revoked ${k.revokedAt.toISOString()}`
				: `last used ${k.lastUsedAt?.toISOString() ?? "never"}`;
			print(
				`${k.prefix}  ${k.scopes.join(",")}  created ${k.createdAt.toISOString()}  ${state}`,
			);
		}
		return 0;
	} finally {
		await pool.end();
	}
}

async function revokeApiKey(
	prefix: string,
	env: Env,
	print: Print,
): Promise<number> {
	const config = loadConfig(env);
	const pool = createPool(config.secrets.databaseUrl());
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const revoked = await revokeKey(tx, prefix);
		if (!revoked) {
			await tx.query("ROLLBACK");
			print(`no active key with prefix ${prefix}`);
			return 1;
		}
		await audit(tx, {
			workspaceId: revoked.workspaceId,
			actor: "owner",
			action: "key.revoked",
			target: prefix,
			result: "ok",
		});
		await tx.query("COMMIT");
		print(`revoked key ${prefix}`);
		return 0;
	} catch (err) {
		await tx.query("ROLLBACK");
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
