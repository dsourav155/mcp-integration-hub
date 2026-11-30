import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../helpers/db.js";

const ADMIN_URL =
	process.env.TEST_DATABASE_URL ?? "postgres://hub:hub@127.0.0.1:5432/hub";

async function databaseExists(name: string): Promise<boolean> {
	const client = new pg.Client({ connectionString: ADMIN_URL });
	await client.connect();
	try {
		const { rowCount } = await client.query(
			"SELECT 1 FROM pg_database WHERE datname = $1",
			[name],
		);
		return rowCount === 1;
	} finally {
		await client.end();
	}
}

describe("p0 test database helper", () => {
	let db: TestDb;

	beforeAll(async () => {
		db = await createTestDb();
	});

	afterAll(async () => {
		await db?.drop();
	});

	it("creates a dedicated database for this worker", async () => {
		expect(db.name).toBe(`hub_test_${process.pid}`);
		expect(await databaseExists(db.name)).toBe(true);
		const { rows } = await db.pool.query<{ v: string }>(
			"SELECT current_setting('server_version') AS v",
		);
		expect(rows[0]?.v).toMatch(/^16\./);
	});

	it("truncates every table", async () => {
		await db.pool.query(
			"CREATE TABLE things (id serial primary key, name text)",
		);
		await db.pool.query("INSERT INTO things (name) VALUES ($1), ($2)", [
			"a",
			"b",
		]);
		await db.truncate();
		const { rows } = await db.pool.query<{ n: string }>(
			"SELECT count(*) AS n FROM things",
		);
		expect(rows[0]?.n).toBe("0");
	});

	it("drops the database", async () => {
		const other = await createTestDb("drop_check");
		expect(await databaseExists(other.name)).toBe(true);
		await other.drop();
		expect(await databaseExists(other.name)).toBe(false);
	});
});
