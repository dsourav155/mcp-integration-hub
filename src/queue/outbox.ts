import type pg from "pg";
import type { PgBoss } from "pg-boss";
import { inSpan } from "../obs/tracing.js";
import { EVENT_QUEUE } from "./jobs.js";

export const BATCH = 100;

export interface OutboxEvent {
	id: string;
	workspaceId: string;
	topic: string;
	payload: Record<string, unknown>;
}

export type Publish = (event: OutboxEvent) => Promise<void>;

// Locks up to one batch of pending rows, publishes them, marks them delivered
// and commits. SKIP LOCKED lets several relays run side by side without ever
// taking the same row. If anything throws before COMMIT, the rows stay pending
// and are published again on the next call: delivery is at-least-once.
export async function relayOnce(
	pool: pg.Pool,
	publish: Publish,
): Promise<number> {
	const tx = await pool.connect();
	try {
		await tx.query("BEGIN");
		const { rows } = await tx.query<OutboxEvent>(
			`SELECT id, workspace_id AS "workspaceId", topic, payload FROM outbox
			 WHERE delivered_at IS NULL ORDER BY id LIMIT $1
			 FOR UPDATE SKIP LOCKED`,
			[BATCH],
		);
		// One span per non-empty batch: idle polls stay out of the traces.
		if (rows.length > 0) {
			await inSpan(
				"outbox relay",
				{ "outbox.events": rows.length },
				async () => {
					for (const event of rows) await publish(event);
					await tx.query(
						"UPDATE outbox SET delivered_at = now() WHERE id = ANY($1::bigint[])",
						[rows.map((r) => r.id)],
					);
				},
			);
		}
		await tx.query("COMMIT");
		return rows.length;
	} catch (err) {
		await tx.query("ROLLBACK");
		throw err;
	} finally {
		tx.release();
	}
}

export function publishToQueue(boss: PgBoss): Publish {
	return async (event) => {
		await boss.send(EVENT_QUEUE, {
			outboxId: event.id,
			workspaceId: event.workspaceId,
			topic: event.topic,
			...event.payload,
		});
	};
}

export interface OutboxRelay {
	stop(): Promise<void>;
}

// Drains the outbox (full batches back to back), then waits intervalMs.
// An error is reported and the loop carries on at the next interval.
export function startOutboxRelay(options: {
	pool: pg.Pool;
	publish: Publish;
	intervalMs?: number;
	onError?: (err: unknown) => void;
}): OutboxRelay {
	const { pool, publish, intervalMs = 1_000, onError = () => {} } = options;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void>;

	const tick = async (): Promise<void> => {
		try {
			while (!stopped && (await relayOnce(pool, publish)) === BATCH) {}
		} catch (err) {
			onError(err);
		}
		if (!stopped) {
			timer = setTimeout(() => {
				running = tick();
			}, intervalMs);
		}
	};

	running = tick();
	return {
		async stop() {
			stopped = true;
			clearTimeout(timer);
			await running;
		},
	};
}
