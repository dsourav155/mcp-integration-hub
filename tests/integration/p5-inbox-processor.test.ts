import { randomBytes } from "node:crypto";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGithubConnector } from "../../src/connectors/github.js";
import { runSync } from "../../src/connectors/run.js";
import { createCipher } from "../../src/core/crypto.js";
import { saveCredential } from "../../src/db/credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { createHttpClient } from "../../src/http/client.js";
import {
	processInbox,
	type SyncRequest,
	startInboxProcessor,
} from "../../src/inbox/processor.js";
import { createBoss, enqueue, ensureQueues } from "../../src/queue/boss.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { fixtureJson, useMockServer } from "../helpers/msw.js";

const cipher = createCipher([{ kid: "k1", key: randomBytes(32) }]);
let nextId = 0;

describe("p5 inbox processor", () => {
	const server = useMockServer();
	let db: TestDb;

	// Records what would be enqueued.
	function recorder() {
		const sent: SyncRequest[] = [];
		return { sent, send: async (r: SyncRequest) => void sent.push(r) };
	}

	async function webhook(
		event: string,
		body: unknown,
		provider = "github",
	): Promise<number> {
		const raw = typeof body === "string" ? body : JSON.stringify(body ?? {});
		const { rows } = await db.pool.query(
			`INSERT INTO inbox (provider, delivery_id, headers, body)
			 VALUES ($1, $2, $3, $4) RETURNING id`,
			[
				provider,
				`d-${++nextId}`,
				{ event, delivery: `d-${nextId}` },
				Buffer.from(raw),
			],
		);
		return Number(rows[0].id);
	}

	async function row(id: number) {
		const { rows } = await db.pool.query(
			"SELECT processed_at IS NOT NULL AS processed, error FROM inbox WHERE id = $1",
			[id],
		);
		return rows[0];
	}

	const issueEvent = (repo: string) => ({
		action: "opened",
		issue: { number: 1 },
		repository: { full_name: repo },
	});

	beforeAll(async () => {
		db = await createTestDb("inboxproc");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
		await db.pool.query(
			"INSERT INTO workspaces (id, name) VALUES ('ws_a', 'A'), ('ws_b', 'B')",
		);
		await db.pool.query(
			`INSERT INTO sources (id, workspace_id, kind, status, settings) VALUES
			 ('src_a', 'ws_a', 'github', 'healthy', '{"account":"octo","repos":["octo/hub","octo/other"]}'),
			 ('src_b', 'ws_b', 'github', 'healthy', '{"account":"octo-b","repos":["Octo/Hub"]}'),
			 ('src_off', 'ws_b', 'github', 'needs_reconnect', '{"account":"octo-c","repos":["octo/hub"]}'),
			 ('src_cal', 'ws_a', 'gcal', 'healthy', '{"account":"primary"}')`,
		);
	});

	it("turns an issue event into one targeted sync per source watching the repo", async () => {
		const id = await webhook("issues", issueEvent("octo/hub"));
		const r = recorder();
		expect(await processInbox(db.pool, r.send)).toBe(1);
		expect(r.sent.sort((x, y) => x.sourceId.localeCompare(y.sourceId))).toEqual(
			[
				{ sourceId: "src_a", reason: "webhook", target: "octo/hub" },
				{ sourceId: "src_b", reason: "webhook", target: "octo/hub" },
			],
		);
		expect(await row(id)).toEqual({ processed: true, error: null });
	});

	it("handles pull request events the same way", async () => {
		await webhook("pull_request", {
			action: "closed",
			pull_request: { number: 2 },
			repository: { full_name: "octo/other" },
		});
		const r = recorder();
		await processInbox(db.pool, r.send);
		expect(r.sent).toEqual([
			{ sourceId: "src_a", reason: "webhook", target: "octo/other" },
		]);
	});

	it("marks other events, test deliveries and unwatched repos processed without a job", async () => {
		const ids = [
			await webhook("ping", { zen: "hi" }),
			await webhook("push", { repository: { full_name: "octo/hub" } }),
			await webhook("issues", issueEvent("someone/else")),
			await webhook("ping", { zen: "chaos" }, "test"),
			// Shaped like a GitHub issue event, but not signed by GitHub.
			await webhook("issues", issueEvent("octo/hub"), "test"),
		];
		const r = recorder();
		expect(await processInbox(db.pool, r.send)).toBe(5);
		expect(r.sent).toEqual([]);
		for (const id of ids) {
			expect(await row(id)).toEqual({ processed: true, error: null });
		}
	});

	it("records malformed events as errors and never retries them", async () => {
		const notJson = await webhook("issues", "{not json");
		const noRepo = await webhook("issues", { action: "opened" });
		const badRepo = await webhook("issues", issueEvent("../../etc"));
		const r = recorder();
		await processInbox(db.pool, r.send);
		expect(r.sent).toEqual([]);
		for (const id of [notJson, noRepo, badRepo]) {
			const state = await row(id);
			expect(state.processed).toBe(true);
			expect(state.error).toMatch(/malformed/);
			expect(state.error).not.toContain("etc");
		}
		// A second pass doesn't pick them up again.
		expect(await processInbox(db.pool, r.send)).toBe(0);
	});

	it("leaves the row for a retry when enqueueing fails", async () => {
		const id = await webhook("issues", issueEvent("octo/hub"));
		await expect(
			processInbox(db.pool, async () => {
				throw new Error("queue down");
			}),
		).rejects.toThrow(/queue down/);
		expect(await row(id)).toEqual({ processed: false, error: null });
		const r = recorder();
		expect(await processInbox(db.pool, r.send)).toBe(1);
		expect(r.sent).toHaveLength(2);
	});

	it("two processors never handle the same row", async () => {
		for (let i = 0; i < 60; i++) {
			await webhook("issues", issueEvent("octo/other"));
		}
		const a = recorder();
		const b = recorder();
		// Slow sends keep each batch's rows locked while the other runs.
		const slow =
			(rec: ReturnType<typeof recorder>) => async (s: SyncRequest) => {
				await new Promise((r) => setTimeout(r, 2));
				await rec.send(s);
			};
		const drain = async (send: (s: SyncRequest) => Promise<void>) => {
			let total = 0;
			for (let n = -1; n !== 0; total += n)
				n = await processInbox(db.pool, send, { batchSize: 7 });
			return total;
		};
		const [na, nb] = await Promise.all([drain(slow(a)), drain(slow(b))]);
		expect(na + nb).toBe(60);
		expect(na).toBeGreaterThan(0);
		expect(nb).toBeGreaterThan(0);
		expect(a.sent.length + b.sent.length).toBe(60);
		const { rows } = await db.pool.query(
			"SELECT count(*)::int AS n FROM inbox WHERE processed_at IS NULL",
		);
		expect(rows[0].n).toBe(0);
	});

	it("wakes up on NOTIFY instead of waiting for the next poll, and enqueues real jobs", async () => {
		const boss = createBoss(db.url);
		await boss.start();
		await ensureQueues(boss);
		const processor = startInboxProcessor({
			pool: db.pool,
			send: (s) => enqueue(boss, "sync.github", s).then(() => {}),
			pollMs: 60_000,
		});
		try {
			await new Promise((r) => setTimeout(r, 300));
			const id = await webhook("issues", issueEvent("octo/other"));
			await db.pool.query("SELECT pg_notify('inbox_new', 'github')");
			const started = Date.now();
			while (!(await row(id)).processed) {
				if (Date.now() - started > 3_000)
					throw new Error("not woken by NOTIFY");
				await new Promise((r) => setTimeout(r, 50));
			}
			const jobs = await boss.findJobs<SyncRequest>("sync.github", {
				queued: true,
			});
			expect(jobs.map((j) => j.data)).toEqual([
				{ sourceId: "src_a", reason: "webhook", target: "octo/other" },
			]);
		} finally {
			await processor.stop();
			await boss.stop({ graceful: false });
		}
	});

	it("a targeted sync fetches only the target repository", async () => {
		await saveCredential(
			db.pool,
			cipher,
			"ws_a",
			"src_a",
			"github_pat_fixture_0123456789",
		);
		const requested: string[] = [];
		server.use(
			http.get(
				"https://api.github.com/repos/:owner/:repo/issues",
				({ params }) => {
					requested.push(`${params.owner}/${params.repo}`);
					return HttpResponse.json(
						fixtureJson<object[]>("github/issues-page2.json"),
					);
				},
			),
		);
		const connector = createGithubConnector({
			request: createHttpClient({ sleep: async () => {} }),
		});
		await runSync({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_a",
			connector,
			target: "OCTO/other",
		});
		expect(requested).toEqual(["octo/other"]);

		requested.length = 0;
		await runSync({
			pool: db.pool,
			cipher,
			workspaceId: "ws_a",
			sourceId: "src_a",
			connector,
		});
		expect(requested.sort()).toEqual(["octo/hub", "octo/other"]);
	});
});
