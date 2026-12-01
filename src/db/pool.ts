import pg from "pg";

export type Queryable = Pick<pg.Pool, "query">;

export function createPool(databaseUrl: string): pg.Pool {
	return new pg.Pool({
		connectionString: databaseUrl,
		max: 10,
		connectionTimeoutMillis: 5_000,
		idleTimeoutMillis: 30_000,
		// A runaway query is cancelled by Postgres instead of holding a connection.
		statement_timeout: 30_000,
	});
}
