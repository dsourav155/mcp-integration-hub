// Applies pending migrations to the production database in DATABASE_URL,
// which the owner sets in their own shell. It first lists what would run,
// then applies only after the database host is typed back. Forward only:
// there is no down. Usage: make migrate-prod
import { fileURLToPath } from "node:url";

const fail = (message) => {
	process.stderr.write(`${message}\n`);
	process.exit(1);
};

const raw = process.env.DATABASE_URL;
if (!raw) fail("set DATABASE_URL in your shell to the production database");
let url;
try {
	url = new URL(raw);
} catch {
	fail("DATABASE_URL is not a URL");
}
if (!["require", "verify-full"].includes(url.searchParams.get("sslmode"))) {
	fail(
		"DATABASE_URL needs sslmode=require: production is reached over TLS only",
	);
}
// Migrations hold an advisory lock for the whole run; a pooled connection
// (Neon's "-pooler" host) can hand the session to someone else mid-run.
if (url.hostname.includes("-pooler.")) {
	fail("use the direct connection string (the host without -pooler)");
}

const { runner } = await import("node-pg-migrate");
const { createInterface } = await import("node:readline/promises");

const options = {
	databaseUrl: raw,
	dir: fileURLToPath(new URL("../migrations", import.meta.url)),
	direction: "up",
	count: Number.POSITIVE_INFINITY,
	migrationsTable: "pgmigrations",
	checkOrder: true,
	log: () => {},
};
const say = (line) => process.stdout.write(`${line}\n`);
const host = url.hostname;

try {
	const pending = await runner({ ...options, dryRun: true });
	if (pending.length === 0) {
		say(`${host} is up to date; nothing to apply`);
		process.exit(0);
	}
	say(`${pending.length} migration(s) to apply on ${host}:`);
	for (const m of pending) say(`  ${m.name}`);

	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(`Type the host (${host}) to apply them: `);
	rl.close();
	if (answer.trim() !== host) fail("not confirmed; nothing applied");

	const applied = await runner(options);
	for (const m of applied) say(`applied ${m.name}`);
	say(`${host} is up to date`);
} catch (err) {
	fail(`migration failed: ${err.message}`);
}
