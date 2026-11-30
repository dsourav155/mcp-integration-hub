import pg from "pg";

const ADMIN_URL =
	process.env.TEST_DATABASE_URL ?? "postgres://hub:hub@127.0.0.1:5432/hub";

export interface TestDb {
	readonly name: string;
	readonly url: string;
	readonly pool: pg.Pool;
	truncate(): Promise<void>;
	drop(): Promise<void>;
}

function urlFor(dbName: string): string {
	const url = new URL(ADMIN_URL);
	url.pathname = `/${dbName}`;
	return url.toString();
}

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: ADMIN_URL });
	try {
		await client.connect();
	} catch (err) {
		throw new Error(
			`cannot reach Postgres at ${new URL(ADMIN_URL).host}; run \`make db-up\` first`,
			{ cause: err },
		);
	}
	try {
		return await fn(client);
	} finally {
		await client.end();
	}
}

// One database per test worker process, so parallel test files never share rows.
export async function createTestDb(suffix?: string): Promise<TestDb> {
	if (suffix !== undefined && !/^[a-z0-9_]+$/.test(suffix)) {
		throw new Error(`invalid test database suffix: ${suffix}`);
	}
	const name = `hub_test_${process.pid}${suffix ? `_${suffix}` : ""}`;
	await admin(async (c) => {
		await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await c.query(`CREATE DATABASE ${name}`);
	});
	const url = urlFor(name);
	const pool = new pg.Pool({ connectionString: url, max: 5 });

	return {
		name,
		url,
		pool,
		async truncate() {
			const { rows } = await pool.query<{ tablename: string }>(
				"SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pgmigrations'",
			);
			if (rows.length === 0) return;
			const tables = rows.map((r) => `"${r.tablename}"`).join(", ");
			await pool.query(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
		},
		async drop() {
			await pool.end();
			await admin((c) =>
				c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
			);
		},
	};
}
