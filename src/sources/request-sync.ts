import type pg from "pg";
import { ApiError } from "../core/errors.js";
import { audit } from "../db/audit.js";
import { forWorkspace, type SourceKind } from "../db/repo.js";

export type EnqueueSync = (source: {
	id: string;
	kind: SourceKind;
}) => Promise<string | null>;

// Queues a sync of one source on someone's request and audits the outcome.
// With minIntervalSeconds, a source whose last successful request (from any
// caller) is more recent than that is refused with RATE_LIMITED. Requests for
// one source are serialised with a transaction lock, so simultaneous callers
// can't both pass the check; a failed enqueue rolls the audit row back.
export async function requestSync(
	deps: { pool: pg.Pool; enqueueSync?: EnqueueSync },
	request: {
		workspaceId: string;
		sourceId: string;
		actor: string;
		requestId?: string | null;
		minIntervalSeconds?: number;
	},
): Promise<{ jobId: string | null }> {
	const { enqueueSync } = deps;
	if (!enqueueSync) {
		throw new ApiError("UNAVAILABLE", "syncs can't be queued right now");
	}
	const { workspaceId, sourceId } = request;
	const client = await deps.pool.connect();
	try {
		await client.query("BEGIN");
		await client.query(
			"SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
			[`sync-request:${workspaceId}:${sourceId}`],
		);
		const source = await forWorkspace(client, workspaceId).getSource(sourceId);
		if (!source) {
			await client.query("ROLLBACK");
			throw new ApiError("NOT_FOUND", "not found");
		}
		const record = (result: string) =>
			audit(client, {
				workspaceId,
				actor: request.actor,
				action: "sync.requested",
				target: source.id,
				result,
				requestId: request.requestId,
			});

		let refusal: ApiError | undefined;
		if (source.status === "needs_reconnect") {
			await record("refused");
			refusal = new ApiError(
				"CONFLICT",
				"the source needs to be reconnected first",
			);
		} else if (request.minIntervalSeconds) {
			const { rows } = await client.query<{ wait: number }>(
				`SELECT ceil(extract(epoch FROM
				          max(at) + make_interval(secs => $3) - clock_timestamp()))::int AS wait
				 FROM audit_log
				 WHERE workspace_id = $1 AND action = 'sync.requested'
				   AND target = $2 AND result = 'ok'
				   AND at > clock_timestamp() - make_interval(secs => $3)`,
				[workspaceId, source.id, request.minIntervalSeconds],
			);
			const wait = rows[0]?.wait;
			if (wait != null && wait > 0) {
				await record("rate_limited");
				refusal = new ApiError(
					"RATE_LIMITED",
					`this source was synced recently; try again in ${wait} s`,
					{ retryAfterSeconds: wait },
				);
			}
		}
		if (refusal) {
			await client.query("COMMIT");
			throw refusal;
		}

		const jobId = await enqueueSync({ id: source.id, kind: source.kind });
		await record("ok");
		await client.query("COMMIT");
		return { jobId };
	} catch (err) {
		await client.query("ROLLBACK").catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}
