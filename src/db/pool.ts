import pg from "pg";

export type Queryable = Pick<pg.Pool, "query">;

export function createPool(
	databaseUrl: string,
	onError: (err: Error) => void = () => {},
): pg.Pool {
	const pool = new pg.Pool({
		connectionString: databaseUrl,
		max: 10,
		connectionTimeoutMillis: 5_000,
		idleTimeoutMillis: 30_000,
		// A runaway query is cancelled by Postgres instead of holding a connection.
		statement_timeout: 30_000,
	});
	// An idle connection that dies (database restart, network drop) is
	// reported here. Without a listener Node treats it as fatal and the whole
	// process exits; with one, the pool discards it and opens a new one on the
	// next query, so the service rides out the outage.
	pool.on("error", onError);
	// A connection that is checked out (held between the statements of a
	// transaction) reports its death on itself, where the pool's listener
	// doesn't reach, and would crash the process the same way. Its next
	// query fails as usual, and the pool drops it when it is released.
	pool.on("connect", (client) => client.on("error", onError));
	return pool;
}
