import type pg from "pg";
import { z } from "zod";
import { GITHUB_REPO } from "../connectors/github.js";
import { findGithubSourcesWatching } from "../db/system.js";

const BATCH = 20;
const POLL_MS = 5_000;
// Events that change an issue or pull request we store.
const TARGETED = new Set(["issues", "pull_request"]);

export interface SyncRequest {
	sourceId: string;
	reason: "webhook";
	target: string;
}

const RepoEvent = z.object({
	repository: z.object({ full_name: z.string().regex(GITHUB_REPO) }),
});

interface InboxRow {
	id: string;
	provider: string;
	event: string | null;
	body: Buffer;
}

// What one row asks for: an error message for a malformed event (kept, never
// retried), or null once its syncs, if any, have been requested.
async function handle(
	pool: pg.Pool,
	row: InboxRow,
	send: (s: SyncRequest) => Promise<void>,
): Promise<string | null> {
	// Only GitHub-signed deliveries may start a sync; test deliveries never do.
	if (row.provider !== "github" || !row.event || !TARGETED.has(row.event)) {
		return null;
	}
	let json: unknown;
	try {
		json = JSON.parse(row.body.toString("utf8"));
	} catch {
		return "malformed event: body is not JSON";
	}
	const parsed = RepoEvent.safeParse(json);
	if (!parsed.success) {
		return "malformed event: no valid repository.full_name";
	}
	const target = parsed.data.repository.full_name;
	for (const sourceId of await findGithubSourcesWatching(pool, target)) {
		await send({ sourceId, reason: "webhook", target });
	}
	return null;
}

// Handles up to batchSize unprocessed rows. SKIP LOCKED lets several
// processors run side by side without taking the same row. The rows are
// marked in the same transaction that claimed them, so if a request fails
// or the process dies the marks roll back and the rows come round again: a
// sync may be requested twice (it is idempotent), never lost. Returns the
// number of rows handled.
export async function processInbox(
	pool: pg.Pool,
	send: (s: SyncRequest) => Promise<void>,
	options: { batchSize?: number } = {},
): Promise<number> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const { rows } = await client.query<InboxRow>(
			`SELECT id, provider, headers->>'event' AS event, body FROM inbox
			 WHERE processed_at IS NULL AND error IS NULL
			 ORDER BY id LIMIT $1
			 FOR UPDATE SKIP LOCKED`,
			[options.batchSize ?? BATCH],
		);
		for (const row of rows) {
			const error = await handle(pool, row, send);
			await client.query(
				"UPDATE inbox SET processed_at = now(), error = $2 WHERE id = $1",
				[row.id, error],
			);
		}
		await client.query("COMMIT");
		return rows.length;
	} catch (err) {
		await client.query("ROLLBACK");
		throw err;
	} finally {
		client.release();
	}
}

export interface InboxProcessor {
	stop(): Promise<void>;
}

// Drains the inbox when the intake announces a delivery (LISTEN inbox_new)
// and also every pollMs, in case a notification was missed.
export function startInboxProcessor(options: {
	pool: pg.Pool;
	send: (s: SyncRequest) => Promise<void>;
	pollMs?: number;
	onError?: (err: unknown) => void;
}): InboxProcessor {
	const { pool, send, pollMs = POLL_MS, onError = () => {} } = options;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | undefined;
	let again = false;

	const drain = async () => {
		try {
			while (!stopped && (await processInbox(pool, send)) === BATCH) {}
		} catch (err) {
			onError(err);
		}
	};
	const run = (): void => {
		if (stopped) return;
		if (running) {
			again = true;
			return;
		}
		clearTimeout(timer);
		running = drain().finally(() => {
			running = undefined;
			if (again) {
				again = false;
				run();
			} else if (!stopped) {
				timer = setTimeout(run, pollMs);
			}
		});
	};

	let listener: pg.PoolClient | undefined;
	const listening = pool
		.connect()
		.then(async (client) => {
			listener = client;
			client.on("error", onError);
			client.on("notification", run);
			await client.query("LISTEN inbox_new");
		})
		.catch(onError);

	run();
	return {
		async stop() {
			stopped = true;
			clearTimeout(timer);
			await listening;
			await running;
			if (listener) {
				listener.off("notification", run);
				await listener.query("UNLISTEN inbox_new").catch(() => {});
				listener.release();
			}
		},
	};
}
