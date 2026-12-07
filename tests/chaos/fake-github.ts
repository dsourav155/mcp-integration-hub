import { createServer, type Server } from "node:http";

// A stand-in for GitHub's issue list on a local port, for the chaos suite.
// Each repository holds a fixed set of invented issues: issue n was created
// at BASE and last updated n seconds later, so every request, from any
// worker process, sees the same data. It honours `since`, pages 100 at a
// time with rel="next" links back to https://api.github.com (what the
// connector expects), and can be told to answer with errors first.

const BASE = Date.parse("2026-01-01T00:00:00Z");
const PER_PAGE = 100;

export interface Scripted {
	status: number;
	headers?: Record<string, string>;
}

export interface FakeGithub {
	/** Base URL to send requests to instead of https://api.github.com. */
	readonly url: string;
	/** Requests received for a repository, including scripted errors. */
	requests(repo: string): number;
	/** The next requests for a repository get these answers, in order;
	 * null serves that request normally. */
	script(repo: string, answers: (Scripted | null)[]): void;
	close(): Promise<void>;
}

function issue(repo: string, n: number) {
	return {
		number: n,
		title: `Chaos issue ${n}`,
		body: `Invented issue ${n} for the chaos suite.`,
		html_url: `https://github.com/${repo}/issues/${n}`,
		user: { login: "chaos-bot" },
		state: "open",
		labels: [],
		created_at: new Date(BASE).toISOString(),
		updated_at: new Date(BASE + n * 1000).toISOString(),
	};
}

export async function startFakeGithub(options: {
	/** Issue count per repository, e.g. {"chaos/big": 5000}. */
	repos: Record<string, number>;
	/** Delay before each page, so a sync takes long enough to interrupt. */
	pageDelayMs?: number;
}): Promise<FakeGithub> {
	const counts = new Map<string, number>();
	const scripts = new Map<string, (Scripted | null)[]>();

	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "https://api.github.com");
		const match = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues$/);
		const repo = match?.[1];
		const total = repo ? options.repos[repo] : undefined;
		if (!repo || total === undefined) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end('{"message":"Not Found"}');
			return;
		}
		counts.set(repo, (counts.get(repo) ?? 0) + 1);

		const queue = scripts.get(repo);
		const scripted = queue?.length ? queue.shift() : null;
		if (scripted) {
			res.writeHead(scripted.status, {
				"content-type": "application/json",
				...scripted.headers,
			});
			res.end('{"message":"scripted failure"}');
			return;
		}

		const since = url.searchParams.get("since");
		const from = since
			? Math.max(1, Math.ceil((Date.parse(since) - BASE) / 1000))
			: 1;
		const page = Number(url.searchParams.get("page") ?? "1");
		const start = from + (page - 1) * PER_PAGE;
		const end = Math.min(total, start + PER_PAGE - 1);
		const body: ReturnType<typeof issue>[] = [];
		for (let n = start; n <= end; n++) body.push(issue(repo, n));

		const headers: Record<string, string> = {
			"content-type": "application/json",
			"x-ratelimit-remaining": "4999",
			"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
		};
		if (end < total) {
			const next = new URL(url.pathname, "https://api.github.com");
			next.search = url.search;
			next.searchParams.set("page", String(page + 1));
			headers.link = `<${next.href}>; rel="next"`;
		}
		setTimeout(() => {
			res.writeHead(200, headers);
			res.end(JSON.stringify(body));
		}, options.pageDelayMs ?? 0);
	});

	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");

	return {
		url: `http://127.0.0.1:${address.port}`,
		requests: (repo) => counts.get(repo) ?? 0,
		script: (repo, answers) => {
			scripts.set(repo, [...(scripts.get(repo) ?? []), ...answers]);
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
