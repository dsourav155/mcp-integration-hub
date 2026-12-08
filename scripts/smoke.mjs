// Smoke test of the deployed service, from outside, like a user:
//   1. wakes both services (free instances sleep when idle);
//   2. the hub is ready (database and queue);
//   3. the API answers with a read-only key and no source needs reconnecting;
//   4. search answers;
//   5. MCP lists its tools;
//   6. a signed test webhook goes through the intake and the hub processes
//      it, seen on the public status page (a bad signature is refused).
// Settings come from the environment and are never printed:
//   HUB_URL, INGRESS_URL, HUB_SMOKE_KEY (read scope), WEBHOOK_TEST_SECRET.
// Usage: make smoke URL=https://… INGRESS_URL=https://…
import { createHmac, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const READ_TOOLS = [
	"get_item",
	"list_sources",
	"recent_changes",
	"search_items",
];
const WAKE_TIMEOUT_MS = 180_000;
const WEBHOOK_TIMEOUT_MS = 60_000;

/** The intake's signature for a test delivery: HMAC-SHA256 of "ts.body". */
export function sign(secret, timestamp, body) {
	const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`);
	return `sha256=${mac.digest("hex")}`;
}

/** A provider's "last processed" time from the status page, or null. */
export function lastProcessed(html, provider) {
	const row = new RegExp(
		`<tr><td>${provider}</td><td class="n">\\d+</td><td class="n">\\d+</td><td>([^<]+)</td></tr>`,
	).exec(html);
	if (!row || row[1] === "never") return null;
	const at = new Date(row[1]);
	return Number.isNaN(at.getTime()) ? null : at;
}

function settings(env) {
	const names = [
		"HUB_URL",
		"INGRESS_URL",
		"HUB_SMOKE_KEY",
		"WEBHOOK_TEST_SECRET",
	];
	const missing = names.filter((n) => !env[n]);
	if (missing.length > 0) {
		throw new Error(`missing settings: ${missing.join(", ")}`);
	}
	const base = (name) => {
		let url;
		try {
			url = new URL(env[name]);
		} catch {
			throw new Error(`${name} must be an https URL`);
		}
		const local = ["127.0.0.1", "localhost"].includes(url.hostname);
		if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
			throw new Error(`${name} must be an https URL (http only for 127.0.0.1)`);
		}
		return url.origin;
	};
	return {
		hub: base("HUB_URL"),
		ingress: base("INGRESS_URL"),
		key: env.HUB_SMOKE_KEY,
		secret: env.WEBHOOK_TEST_SECRET,
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => process.stdout.write(`${line}\n`);

async function request(url, init = {}) {
	const started = Date.now();
	const res = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(30_000),
	});
	const text = await res.text();
	return { res, text, ms: Date.now() - started };
}

function check(condition, message) {
	if (!condition) throw new Error(message);
}

async function wake(url) {
	const started = Date.now();
	for (;;) {
		try {
			const { res } = await request(url);
			if (res.status === 200) return Date.now() - started;
		} catch {
			// Asleep or starting: the platform holds or drops the request.
		}
		if (Date.now() - started > WAKE_TIMEOUT_MS) {
			throw new Error(
				`${url} did not answer 200 within ${WAKE_TIMEOUT_MS / 1000} s`,
			);
		}
		await sleep(5_000);
	}
}

async function mcp(s) {
	const headers = {
		authorization: `Bearer ${s.key}`,
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	const post = (body, extra = {}) =>
		request(`${s.hub}/mcp`, {
			method: "POST",
			headers: { ...headers, ...extra },
			body: JSON.stringify(body),
		});
	const init = await post({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "smoke", version: "1" },
		},
	});
	check(init.res.status === 200, `MCP initialize answered ${init.res.status}`);
	const session = init.res.headers.get("mcp-session-id");
	check(session, "MCP initialize returned no session id");
	const version = JSON.parse(init.text).result?.protocolVersion;
	const inSession = {
		"mcp-session-id": session,
		"mcp-protocol-version": version ?? "2025-06-18",
	};
	try {
		await post(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			inSession,
		);
		const list = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			inSession,
		);
		check(
			list.res.status === 200,
			`MCP tools/list answered ${list.res.status}`,
		);
		const names = (JSON.parse(list.text).result?.tools ?? []).map(
			(t) => t.name,
		);
		const absent = READ_TOOLS.filter((t) => !names.includes(t));
		check(absent.length === 0, `MCP tools missing: ${absent.join(", ")}`);
		return { names, ms: init.ms + list.ms };
	} finally {
		await request(`${s.hub}/mcp`, {
			method: "DELETE",
			headers: { ...headers, ...inSession },
		}).catch(() => {});
	}
}

async function webhook(s) {
	const statusPage = async () =>
		lastProcessed((await request(`${s.hub}/`)).text, "test");
	const before = await statusPage();
	const send = (signature) => {
		const body = JSON.stringify({ smoke: true, at: new Date().toISOString() });
		const ts = String(Math.floor(Date.now() / 1000));
		return request(`${s.ingress}/webhooks/test`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-event": "ping",
				"x-hub-delivery": `smoke-${Date.now()}-${randomBytes(4).toString("hex")}`,
				"x-hub-timestamp": ts,
				"x-hub-signature-256": signature ?? sign(s.secret, ts, body),
			},
			body,
		});
	};
	const forged = await send(`sha256=${"0".repeat(64)}`);
	check(
		forged.res.status === 401,
		`a forged signature got ${forged.res.status}, not 401`,
	);
	const sent = await send();
	check(
		sent.res.status === 202,
		`the signed webhook got ${sent.res.status}, not 202`,
	);
	const started = Date.now();
	for (;;) {
		const at = await statusPage();
		if (at && (!before || at > before)) return Date.now() - started;
		if (Date.now() - started > WEBHOOK_TIMEOUT_MS) {
			throw new Error(
				`the hub did not process the webhook within ${WEBHOOK_TIMEOUT_MS / 1000} s`,
			);
		}
		await sleep(3_000);
	}
}

async function main() {
	let s;
	try {
		s = settings(process.env);
	} catch (err) {
		process.stderr.write(`${err.message}\n`);
		process.exit(1);
	}
	const auth = { headers: { authorization: `Bearer ${s.key}` } };
	const steps = [
		[
			"wake",
			async () => {
				const [hub, ingress] = await Promise.all([
					wake(`${s.hub}/health`),
					wake(`${s.ingress}/healthz`),
				]);
				return `hub ${hub} ms, intake ${ingress} ms`;
			},
		],
		[
			"ready",
			async () => {
				const { res, ms } = await request(`${s.hub}/ready`);
				check(res.status === 200, `/ready answered ${res.status}`);
				return `${ms} ms`;
			},
		],
		[
			"sources",
			async () => {
				const { res, text, ms } = await request(`${s.hub}/v1/sources`, auth);
				check(res.status === 200, `/v1/sources answered ${res.status}`);
				const sources = JSON.parse(text).data;
				const stuck = sources.filter((x) => x.status === "needs_reconnect");
				check(
					stuck.length === 0,
					`source(s) need reconnecting: ${stuck.map((x) => x.id).join(", ")}`,
				);
				return `${sources.length} source(s), none needs reconnecting, ${ms} ms`;
			},
		],
		[
			"search",
			async () => {
				const { res, text, ms } = await request(
					`${s.hub}/v1/search?q=smoke&limit=1`,
					auth,
				);
				check(
					res.status === 200 && JSON.parse(text).ok,
					`/v1/search answered ${res.status}`,
				);
				return `${ms} ms`;
			},
		],
		[
			"mcp",
			async () => {
				const { names, ms } = await mcp(s);
				return `${names.length} tools (${names.join(", ")}), ${ms} ms`;
			},
		],
		[
			"webhook",
			async () =>
				`forged one refused, signed one processed after ${await webhook(s)} ms`,
		],
	];
	for (const [name, step] of steps) {
		try {
			say(`ok    ${name.padEnd(8)} ${await step()}`);
		} catch (err) {
			say(`FAIL  ${name.padEnd(8)} ${err.message}`);
			process.exit(1);
		}
	}
	say("PASS");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
