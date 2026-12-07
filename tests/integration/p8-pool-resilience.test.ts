import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/db/pool.js";
import { createTestDb, type TestDb } from "../helpers/db.js";
import { startTcpProxy, type TcpProxy } from "../helpers/tcp-proxy.js";

describe("p8 the database pool survives a dropped connection", () => {
	let db: TestDb;
	let proxy: TcpProxy;
	let url: string;

	beforeAll(async () => {
		db = await createTestDb("poolres");
		const u = new URL(db.url);
		proxy = await startTcpProxy({
			host: u.hostname,
			port: Number(u.port || 5432),
		});
		u.hostname = "127.0.0.1";
		u.port = String(proxy.port);
		url = u.toString();
	});

	afterAll(async () => {
		await proxy?.close();
		await db?.drop();
	});

	it("an idle connection dying is logged, not fatal, and the pool recovers", async () => {
		const errors: string[] = [];
		const pool = createPool(url, (err) => errors.push(err.name));
		try {
			// Leaves one idle connection in the pool.
			expect((await pool.query("SELECT 1 AS one")).rows[0].one).toBe(1);
			expect(pool.idleCount).toBe(1);

			// The database goes away under the idle connection. Without a
			// listener, the pool's 'error' event would crash the process.
			await proxy.down();
			await new Promise((r) => setTimeout(r, 300));
			expect(errors.length).toBeGreaterThanOrEqual(1);

			await proxy.up();
			expect((await pool.query("SELECT 2 AS two")).rows[0].two).toBe(2);
		} finally {
			await pool.end();
		}
	});

	it("a checked-out connection killed between queries is logged, not fatal, and not reused", async () => {
		const errors: string[] = [];
		const pool = createPool(db.url, (err) => errors.push(err.name));
		try {
			// Held between two statements, as inside a transaction.
			const client = await pool.connect();
			const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0]
				.pid;

			// What a database restart sends every session: FATAL 57P01. The
			// client is checked out, so the pool's listener doesn't cover it.
			await db.pool.query("SELECT pg_terminate_backend($1)", [pid]);
			await new Promise((r) => setTimeout(r, 300));
			expect(errors.length).toBeGreaterThanOrEqual(1);

			await expect(client.query("SELECT 1")).rejects.toThrow();
			client.release();
			expect((await pool.query("SELECT 3 AS three")).rows[0].three).toBe(3);
		} finally {
			await pool.end();
		}
	});
});
