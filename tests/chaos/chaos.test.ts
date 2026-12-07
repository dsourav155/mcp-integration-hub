import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createBoss, enqueue } from "../../src/queue/boss.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { type FakeGithub, startFakeGithub } from "./fake-github.js";

// The chaos suite: the real worker, as its own process, against local
// Postgres and a fake GitHub, while things go wrong. Every case must end with
// every issue stored exactly once. Local only: it restarts the compose
// database and kills processes.

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "../..");
const WORKER = join(import.meta.dirname, "worker.mjs");
const KEY = randomBytes(32);
const cipher = createCipher([{ kid: "k1", key: KEY }]);
const TOKEN = "github_pat_chaosFixtureToken_0123456789";

const report: Record<string, string | number>[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Polls until `check` returns a value; errors (a database mid-restart)
// count as "not yet".
async function waitFor<T>(
	label: string,
	check: () => Promise<T | undefined | false>,
	timeoutMs: number,
): Promise<T> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		try {
			const value = await check();
			if (value !== undefined && value !== false) return value;
		} catch {}
		await sleep(100);
	}
	throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
}

interface WorkerProcess {
	child: ChildProcess;
	output(): string;
	exited: Promise<number | null>;
}

async function startWorkerProcess(
	db: TestDb,
	fake: FakeGithub,
): Promise<WorkerProcess> {
	let out = "";
	const child = spawn(process.execPath, [WORKER], {
		cwd: ROOT,
		// Only what the worker needs: nothing from the owner's shell.
		env: {
			PATH: process.env.PATH,
			DATABASE_URL: db.url,
			HUB_ROLES: "worker",
			HUB_LOG_LEVEL: "info",
			HUB_ENCRYPTION_KEYS: `k1:${KEY.toString("base64")}`,
			CHAOS_GITHUB_URL: fake.url,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (d) => {
		out += d;
	});
	child.stderr?.on("data", (d) => {
		out += d;
	});
	const exited = new Promise<number | null>((resolve) =>
		child.once("exit", (code) => resolve(code)),
	);
	await waitFor(
		"the worker to start",
		async () => out.includes("worker ready"),
		30_000,
	).catch((err) => {
		child.kill("SIGKILL");
		throw new Error(`${err.message}\n${out}`);
	});
	return { child, output: () => out, exited };
}

async function stopWorkerProcess(w: WorkerProcess | undefined) {
	if (!w) return;
	// The worker's own log, for working out why a case failed.
	if (process.env.CHAOS_WORKER_LOG) {
		appendFileSync(process.env.CHAOS_WORKER_LOG, `--- worker\n${w.output()}`);
	}
	if (w.child.exitCode !== null) return;
	w.child.kill("SIGTERM");
	await Promise.race([w.exited, sleep(10_000)]);
	if (w.child.exitCode === null) w.child.kill("SIGKILL");
}

async function setupSource(name: string, repo: string) {
	const db = await createTestDb(`chaos_${name}`);
	// The database restart case cuts these connections too.
	db.pool.on("error", () => {});
	await migrate(db.url, "up");
	await db.pool.query(
		"INSERT INTO workspaces (id, name) VALUES ('ws_chaos', 'Chaos')",
	);
	await db.pool.query(
		`INSERT INTO sources (id, workspace_id, kind, status, settings)
		 VALUES ('src_chaos', 'ws_chaos', 'github', 'new', $1)`,
		[{ account: "chaos-bot", repos: [repo] }],
	);
	await saveCredential(db.pool, cipher, "ws_chaos", "src_chaos", TOKEN);
	return db;
}

async function counts(db: TestDb) {
	const { rows } = await db.pool.query<{
		items: number;
		distinct_keys: number;
		created: number;
	}>(
		`SELECT
		   (SELECT count(*)::int FROM items WHERE source_id = 'src_chaos') AS items,
		   (SELECT count(DISTINCT natural_key)::int FROM items WHERE source_id = 'src_chaos') AS distinct_keys,
		   (SELECT count(*)::int FROM item_changes c JOIN items i ON i.id = c.item_id
		     WHERE i.source_id = 'src_chaos' AND c.change = 'created') AS created`,
	);
	const row = rows[0];
	if (!row) throw new Error("no counts");
	return row;
}

async function syncJobs(db: TestDb, reason?: string) {
	const { rows } = await db.pool.query<{ state: string; retry_count: number }>(
		`SELECT state, retry_count FROM pgboss.job
		 WHERE name = 'sync.github' AND data->>'sourceId' = 'src_chaos'
		   AND ($1::text IS NULL OR data->>'reason' = $1)`,
		[reason ?? null],
	);
	return rows;
}

async function requestSync(db: TestDb) {
	const boss = createBoss(db.url, () => {}, { sendOnly: true });
	await boss.start();
	try {
		await enqueue(boss, "sync.github", {
			sourceId: "src_chaos",
			reason: "chaos",
		});
	} finally {
		await boss.stop({ graceful: false });
	}
}

// All of `total` stored, each once, and the sync job finished.
async function waitForCompleteSync(
	db: TestDb,
	total: number,
	timeoutMs: number,
) {
	return waitFor(
		`${total} items and a completed sync`,
		async () => {
			const c = await counts(db);
			const jobs = await syncJobs(db);
			return c.items >= total && jobs.some((j) => j.state === "completed")
				? c
				: undefined;
		},
		timeoutMs,
	).catch(async (err) => {
		const c = await counts(db).catch(() => undefined);
		const jobs = await syncJobs(db).catch(() => undefined);
		throw new Error(
			`${err.message}; items ${JSON.stringify(c)}; jobs ${JSON.stringify(jobs)}`,
		);
	});
}

describe("chaos", () => {
	beforeAll(() => {
		const admin = new URL(
			process.env.TEST_DATABASE_URL ?? "postgres://hub:hub@127.0.0.1:5432/hub",
		);
		if (!["127.0.0.1", "localhost"].includes(admin.hostname)) {
			throw new Error("the chaos suite only runs against a local database");
		}
		if (!existsSync(join(ROOT, "dist/worker.js"))) {
			throw new Error("dist/ is missing: run `make build` (make chaos does)");
		}
	});

	// One line per case, appended to CHAOS_REPORT (set by scripts/chaos.sh,
	// which prints it at the end).
	afterAll(() => {
		const file = process.env.CHAOS_REPORT;
		if (!file) return;
		for (const row of report) {
			appendFileSync(
				file,
				`${String(row.case).padEnd(22)} items ${row.items}  distinct ${row.distinct}  created ${row.created}  ${row.detail}\n`,
			);
		}
	});

	it("kill -9 mid-sync: a new worker finishes the job with every issue stored once", async () => {
		const total = 5000;
		const fake = await startFakeGithub({
			repos: { "chaos/big": total },
			pageDelayMs: 40,
		});
		const db = await setupSource("kill", "chaos/big");
		let first: WorkerProcess | undefined;
		let second: WorkerProcess | undefined;
		try {
			first = await startWorkerProcess(db, fake);
			await requestSync(db);
			const atKill = await waitFor(
				"about 20 pages stored",
				async () => {
					const c = await counts(db);
					return c.items >= 2000 ? c.items : undefined;
				},
				60_000,
			);
			first.child.kill("SIGKILL");
			await first.exited;
			const killedAt = Date.now();
			expect(atKill).toBeLessThan(total);

			second = await startWorkerProcess(db, fake);
			const c = await waitForCompleteSync(db, total, 240_000);
			const recovery = Math.round((Date.now() - killedAt) / 1000);
			const jobs = await syncJobs(db);

			report.push({
				case: "1 kill -9 mid-sync",
				items: c.items,
				distinct: c.distinct_keys,
				created: c.created,
				detail: `killed at ${atKill} items; finished ${recovery} s later; job retried ${jobs[0]?.retry_count ?? "?"}x`,
			});
			expect(c.items).toBe(total);
			expect(c.distinct_keys).toBe(c.items);
			expect(c.created).toBe(total);
			expect(second.output()).not.toContain(TOKEN);
		} finally {
			await stopWorkerProcess(first);
			await stopWorkerProcess(second);
			await fake.close();
			await db.drop();
		}
	});

	it("database restart mid-sync: the job is retried and every issue is stored once", async () => {
		const total = 5000;
		const fake = await startFakeGithub({
			repos: { "chaos/big": total },
			pageDelayMs: 40,
		});
		const db = await setupSource("restart", "chaos/big");
		let worker: WorkerProcess | undefined;
		try {
			worker = await startWorkerProcess(db, fake);
			await requestSync(db);
			const atRestart = await waitFor(
				"about 20 pages stored",
				async () => {
					const c = await counts(db);
					return c.items >= 2000 ? c.items : undefined;
				},
				60_000,
			);
			const restartedAt = Date.now();
			await run("docker", ["compose", "restart", "postgres"], { cwd: ROOT });
			await run("docker", ["compose", "up", "-d", "--wait", "postgres"], {
				cwd: ROOT,
			});
			expect(atRestart).toBeLessThan(total);

			const c = await waitForCompleteSync(db, total, 240_000);
			const recovery = Math.round((Date.now() - restartedAt) / 1000);
			const jobs = await syncJobs(db);

			report.push({
				case: "2 database restart",
				items: c.items,
				distinct: c.distinct_keys,
				created: c.created,
				detail: `restarted at ${atRestart} items; finished ${recovery} s later; job retried ${jobs[0]?.retry_count ?? "?"}x; worker alive: ${worker.child.exitCode === null}`,
			});
			expect(c.items).toBe(total);
			expect(c.distinct_keys).toBe(c.items);
			expect(c.created).toBe(total);
			// The worker rode out the outage instead of crashing.
			expect(worker.child.exitCode).toBeNull();
		} finally {
			await stopWorkerProcess(worker);
			await fake.close();
			await db.drop();
		}
	});

	it("provider errors: 502 twice, then a 429 with Retry-After 2, and the sync still completes", async () => {
		const total = 250;
		const fake = await startFakeGithub({ repos: { "chaos/flaky": total } });
		fake.script("chaos/flaky", [
			{ status: 502 },
			{ status: 502 },
			null,
			{ status: 429, headers: { "retry-after": "2" } },
		]);
		const db = await setupSource("errors", "chaos/flaky");
		let worker: WorkerProcess | undefined;
		try {
			worker = await startWorkerProcess(db, fake);
			const started = Date.now();
			await requestSync(db);
			const c = await waitForCompleteSync(db, total, 60_000);
			const took = Date.now() - started;
			const attempts = fake.requests("chaos/flaky");
			const jobs = await syncJobs(db);

			report.push({
				case: "3 provider errors",
				items: c.items,
				distinct: c.distinct_keys,
				created: c.created,
				detail: `${attempts} requests for 3 pages (2x 502, 1x 429); job retried ${jobs[0]?.retry_count ?? "?"}x; ${(took / 1000).toFixed(1)} s`,
			});
			expect(c.items).toBe(total);
			expect(c.distinct_keys).toBe(c.items);
			expect(c.created).toBe(total);
			// 3 pages + 2 retried 502s + 1 retried 429.
			expect(attempts).toBe(6);
			// Retry-After was honoured.
			expect(took).toBeGreaterThanOrEqual(2000);
			// The HTTP client rode out the errors inside the one job: the queue
			// never had to retry it.
			expect(jobs).toHaveLength(1);
			expect(jobs[0]?.retry_count).toBe(0);
		} finally {
			await stopWorkerProcess(worker);
			await fake.close();
			await db.drop();
		}
	});

	it("duplicate webhooks: the same signed delivery 10 times makes one inbox row and one sync", async () => {
		const total = 30;
		const fake = await startFakeGithub({ repos: { "chaos/small": total } });
		const db = await setupSource("webhooks", "chaos/small");
		const dir = mkdtempSync(join(tmpdir(), "hub-chaos-"));
		const secret = randomBytes(32).toString("hex");
		let worker: WorkerProcess | undefined;
		let ingress: ChildProcess | undefined;
		try {
			const bin = join(dir, "ingress");
			await run("go", ["build", "-o", bin, "."], {
				cwd: join(ROOT, "ingress"),
			});
			const port = await freePort();
			ingress = spawn(bin, [], {
				env: {
					PATH: process.env.PATH,
					DATABASE_URL: db.url,
					GITHUB_WEBHOOK_SECRET: secret,
					INGRESS_PORT: String(port),
				},
				stdio: "ignore",
			});
			const base = `http://127.0.0.1:${port}`;
			await waitFor(
				"the intake to start",
				async () => (await fetch(`${base}/healthz`)).ok,
				30_000,
			);
			worker = await startWorkerProcess(db, fake);

			const body = JSON.stringify({
				action: "edited",
				issue: { number: 7 },
				repository: { full_name: "chaos/small" },
			});
			const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
			const delivery = randomUUID();
			const statuses = await Promise.all(
				Array.from({ length: 10 }, async () => {
					const res = await fetch(`${base}/webhooks/github`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-github-event": "issues",
							"x-github-delivery": delivery,
							"x-hub-signature-256": signature,
						},
						body,
					});
					return res.status;
				}),
			);
			expect(statuses).toEqual(Array(10).fill(202));

			const c = await waitForCompleteSync(db, total, 60_000);
			// Long enough for a second job to show up, if one were coming.
			await sleep(3000);
			const { rows } = await db.pool.query<{ n: number; processed: number }>(
				"SELECT count(*)::int AS n, count(processed_at)::int AS processed FROM inbox",
			);
			const webhookJobs = await syncJobs(db, "webhook");

			report.push({
				case: "4 duplicate webhooks",
				items: c.items,
				distinct: c.distinct_keys,
				created: c.created,
				detail: `10 deliveries -> ${rows[0]?.n} inbox row(s), ${webhookJobs.length} sync job(s)`,
			});
			expect(rows[0]).toEqual({ n: 1, processed: 1 });
			expect(webhookJobs).toHaveLength(1);
			expect(webhookJobs[0]?.state).toBe("completed");
			expect(c.items).toBe(total);
			expect(c.distinct_keys).toBe(c.items);
		} finally {
			ingress?.kill("SIGTERM");
			await stopWorkerProcess(worker);
			await fake.close();
			await db.drop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}
