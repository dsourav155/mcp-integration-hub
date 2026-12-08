import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { createCipher } from "../../src/core/crypto.js";
import { migrate } from "../../src/db/migrate.js";
import { createTestDb, type TestDb } from "../helpers/db.js";

// The status page shows webhook deliveries per provider (waiting, failed,
// last processed), so a smoke test can see a delivery travel from the
// intake through the hub without holding an admin key.
describe("p9 status page shows webhook deliveries", () => {
	let db: TestDb;
	const app = () =>
		buildApp({
			pool: db.pool,
			cipher: createCipher([{ kid: "k1", key: randomBytes(32) }]),
			publicUrl: "https://hub.example.test",
			googleClientId: undefined,
			status: { roles: ["api"], commit: "abc1234", queueReady: () => true },
		});

	beforeAll(async () => {
		db = await createTestDb("status_webhooks");
		await migrate(db.url, "up");
	});

	afterAll(async () => {
		await db?.drop();
	});

	beforeEach(async () => {
		await db.truncate();
	});

	it("counts waiting and failed deliveries and the last processed time per provider", async () => {
		await db.pool.query(
			`INSERT INTO inbox (provider, delivery_id, received_at, headers, body, processed_at, error) VALUES
			 ('test', 'smoke-old', now(), '{}', 'x', '2026-12-09T08:00:00Z', NULL),
			 ('test', 'smoke-new', now(), '{}', 'x', '2026-12-09T09:30:00Z', NULL),
			 ('github', 'gh-waiting-1', now(), '{"event":"issues"}', '{"repository":{"full_name":"alice/private-repo"}}', NULL, NULL),
			 ('github', 'gh-bad-2', now(), '{"event":"issues"}', 'not json', '2026-12-09T07:00:00Z', 'malformed event: body is not JSON')`,
		);
		const res = await app().inject({ url: "/" });
		expect(res.statusCode).toBe(200);
		const html = res.body;
		expect(html).toContain("<h2>Webhooks</h2>");
		expect(html).toContain(
			'<tr><td>github</td><td class="n">1</td><td class="n">1</td><td>2026-12-09T07:00:00.000Z</td></tr>',
		);
		expect(html).toContain(
			'<tr><td>test</td><td class="n">0</td><td class="n">0</td><td>2026-12-09T09:30:00.000Z</td></tr>',
		);
		// Counts and times only: no delivery ids, payloads or errors.
		for (const hidden of [
			"smoke-new",
			"gh-waiting-1",
			"alice/private-repo",
			"malformed event",
		]) {
			expect(html, hidden).not.toContain(hidden);
		}
	});

	it("says so when no webhook has arrived yet", async () => {
		const res = await app().inject({ url: "/" });
		expect(res.body).toContain("No webhooks yet");
	});
});
