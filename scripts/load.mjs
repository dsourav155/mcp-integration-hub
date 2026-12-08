// Load test for search: 20 requests a second for 60 seconds on /v1/search
// over 10,000 invented items, then the p50, p95 and p99 response times.
// It creates its own database on the local Postgres and drops it at the end,
// and serves the real API from the compiled build (`make build`).
// Local only. Usage: make load
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";

const ITEMS = 10_000;
const RATE = 20;
const SECONDS = 60;
// The API allows 120 requests a minute per key; spread over 20 keys, each
// sees 60, so the test measures search rather than the rate limiter.
const KEYS = 20;
const P95_TARGET_MS = 150;
const DB_NAME = "hub_load";

const adminUrl =
	process.env.TEST_DATABASE_URL ?? "postgres://hub:hub@127.0.0.1:5432/hub";
const isLocal = (url) => {
	try {
		return ["127.0.0.1", "localhost"].includes(new URL(url).hostname);
	} catch {
		return false;
	}
};
if (!isLocal(adminUrl)) {
	process.stderr.write("the load test only runs against the local database\n");
	process.exit(1);
}
if (!existsSync(new URL("../dist/api/app.js", import.meta.url))) {
	process.stderr.write("no build found; run `make build` first\n");
	process.exit(1);
}

const { default: pg } = await import("pg");
const { default: autocannon } = await import("autocannon");
const { buildApp } = await import("../dist/api/app.js");
const { createKey } = await import("../dist/api/keys.js");
const { createCipher } = await import("../dist/core/crypto.js");
const { newId } = await import("../dist/core/ids.js");
const { migrate } = await import("../dist/db/migrate.js");
const { createPool } = await import("../dist/db/pool.js");

// Invented text. Words are drawn so the first ones are common and the last
// rare, as in real issues, giving queries that match most items, some or none.
const WORDS =
	`sync error page token retry webhook calendar event issue repo timeout
	cursor queue worker job deploy build test cache index search query limit
	batch schema migration rollback lock latency memory disk network proxy
	header payload signature secret rotate expire refresh backoff jitter
	throttle quota parser feed crawler robots sitemap mirror archive export
	import upload download stream buffer socket handshake certificate domain
	gateway ingress tenant workspace audit metric trace span alert incident
	runbook drill postmortem outage replica vacuum checkpoint`.split(/\s+/);
// Mid-frequency words, a two-word query, rare words and a word in no item.
const QUERIES = [
	"sync",
	"webhook timeout",
	"calendar",
	"retry backoff",
	"migration rollback",
	"postmortem",
	"vacuum checkpoint",
	"tenant audit",
	"crawler robots",
	"kangaroo",
];

function random(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = random(42);
// Zipf-like: word i is drawn about 1/(i+1) as often as the first.
const weights = WORDS.map((_, i) => 1 / (i + 1));
const total = weights.reduce((a, b) => a + b, 0);
function word() {
	let r = rand() * total;
	for (let i = 0; i < WORDS.length; i++) {
		r -= weights[i];
		if (r <= 0) return WORDS[i];
	}
	return WORDS[WORDS.length - 1];
}
const words = (n) => Array.from({ length: n }, word).join(" ");

function percentile(sorted, p) {
	return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

const target = new URL(adminUrl);
target.pathname = `/${DB_NAME}`;
const url = target.toString();

async function admin(sql) {
	const client = new pg.Client({ connectionString: adminUrl });
	await client.connect();
	try {
		await client.query(sql);
	} finally {
		await client.end();
	}
}

async function seed(pool) {
	await pool.query(
		"INSERT INTO workspaces (id, name) VALUES ('ws_load', 'Load')",
	);
	await pool.query(
		`INSERT INTO sources (id, workspace_id, kind, status, settings)
		 VALUES ('src_load', 'ws_load', 'github', 'healthy', $1)`,
		[{ account: "load-bot", repos: ["load/test"] }],
	);
	const start = Date.parse("2026-01-01T00:00:00Z");
	for (let from = 0; from < ITEMS; from += 1000) {
		const rows = {
			id: [],
			key: [],
			title: [],
			body: [],
			url: [],
			at: [],
			hash: [],
		};
		for (let n = from + 1; n <= Math.min(from + 1000, ITEMS); n++) {
			const title = words(6);
			const body = words(80);
			rows.id.push(newId());
			rows.key.push(`load/test#${n}`);
			rows.title.push(title);
			rows.body.push(body);
			rows.url.push(`https://github.com/load/test/issues/${n}`);
			rows.at.push(new Date(start + n * 60_000).toISOString());
			rows.hash.push(
				createHash("sha256")
					.update(title + body)
					.digest(),
			);
		}
		await pool.query(
			`INSERT INTO items (id, workspace_id, source_id, kind, natural_key,
			   title, body, url, updated_at, content_hash)
			 SELECT id, 'ws_load', 'src_load', 'issue', key, title, body, url, at, hash
			 FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
			   $6::timestamptz[], $7::bytea[]) AS t(id, key, title, body, url, at, hash)`,
			[rows.id, rows.key, rows.title, rows.body, rows.url, rows.at, rows.hash],
		);
	}
	await pool.query("ANALYZE items");
	const keys = [];
	for (let i = 0; i < KEYS; i++) {
		keys.push((await createKey(pool, "ws_load", ["read"])).key);
	}
	return keys;
}

const say = (line) => process.stdout.write(`${line}\n`);

await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
await admin(`CREATE DATABASE ${DB_NAME}`);
const pool = createPool(url);
let app;
let failed = false;
try {
	await migrate(url, "up");
	say(`seeding ${ITEMS} items`);
	const keys = await seed(pool);
	app = buildApp({
		pool,
		cipher: createCipher([{ kid: "load", key: randomBytes(32) }]),
		publicUrl: "http://127.0.0.1",
		googleClientId: undefined,
	});
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	const path = (i) =>
		`/v1/search?q=${encodeURIComponent(QUERIES[i % QUERIES.length])}&limit=20`;

	// Warm: every query once per key, so plans and pages are cached (the
	// target is for a warm service). These requests are not counted.
	for (let i = 0; i < KEYS; i++) {
		const res = await fetch(base + path(i), {
			headers: { authorization: `Bearer ${keys[i]}` },
		});
		if (res.status !== 200) throw new Error(`warm-up got ${res.status}`);
	}

	say(`${RATE} requests/s for ${SECONDS} s on /v1/search`);
	let sent = 0;
	const times = [];
	const statuses = new Map();
	const run = autocannon({
		url: base,
		connections: 10,
		overallRate: RATE,
		duration: SECONDS,
		requests: [
			{
				setupRequest: (req) => {
					const i = sent++;
					req.path = path(i);
					req.headers = {
						...req.headers,
						authorization: `Bearer ${keys[i % KEYS]}`,
					};
					return req;
				},
			},
		],
	});
	run.on("response", (_client, status, _bytes, ms) => {
		times.push(ms);
		statuses.set(status, (statuses.get(status) ?? 0) + 1);
	});
	const result = await run;

	times.sort((a, b) => a - b);
	const ms = (v) => `${v.toFixed(1)} ms`;
	const p95 = percentile(times, 95);
	const { rows } = await pool.query(
		"SELECT current_setting('server_version') AS v",
	);
	const cpu = os.cpus()[0]?.model ?? "unknown cpu";
	say("");
	say("load results");
	say(`requests  ${times.length} (${(times.length / SECONDS).toFixed(1)}/s)`);
	say(`statuses  ${[...statuses].map(([s, n]) => `${s}: ${n}`).join(", ")}`);
	say(`errors    ${result.errors} errors, ${result.timeouts} timeouts`);
	say(`p50       ${ms(percentile(times, 50))}`);
	say(`p95       ${ms(p95)} (target ${P95_TARGET_MS} ms)`);
	say(`p99       ${ms(percentile(times, 99))}`);
	say(`max       ${ms(times[times.length - 1])}`);
	say(
		`machine   ${cpu}, ${os.cpus().length} cores; Postgres ${rows[0].v}; Node ${process.version}`,
	);
	failed =
		times.length === 0 ||
		result.errors > 0 ||
		result.timeouts > 0 ||
		[...statuses.keys()].some((s) => s !== 200) ||
		p95 > P95_TARGET_MS;
	say(failed ? "FAIL" : "PASS");
} catch (err) {
	failed = true;
	process.stderr.write(`load test failed: ${err.message}\n`);
} finally {
	await app?.close();
	await pool.end();
	await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
}
process.exit(failed ? 1 : 0);
