import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/log.js";

function capture() {
	const lines: string[] = [];
	const stream = new Writable({
		write(chunk, _enc, cb) {
			lines.push(chunk.toString());
			cb();
		},
	});
	return { lines, stream };
}

describe("p0 log", () => {
	it("writes one JSON object per line", () => {
		const { lines, stream } = capture();
		createLogger({ level: "info" }, stream).info({ job_id: "j1" }, "started");
		const entry = JSON.parse(lines[0] ?? "");
		expect(entry.msg).toBe("started");
		expect(entry.job_id).toBe("j1");
	});

	it("redacts tokens, secrets, auth headers and bodies", () => {
		const { lines, stream } = capture();
		createLogger({ level: "info" }, stream).info(
			{
				github: { token: "tok-AAA111" },
				oauth: { refresh_token: "ref-BBB222", access_token: "acc-CCC333" },
				webhook: { secret: "sec-DDD444" },
				req: { headers: { authorization: "Bearer EEE555" } },
				body: "private item content FFF666",
			},
			"sync",
		);
		const out = lines.join("");
		for (const s of [
			"AAA111",
			"BBB222",
			"CCC333",
			"DDD444",
			"EEE555",
			"FFF666",
		]) {
			expect(out).not.toContain(s);
		}
		expect(JSON.parse(out).github.token).toBe("[redacted]");
	});

	it("redacts secret fields at the top level too", () => {
		const { lines, stream } = capture();
		createLogger({ level: "info" }, stream).info(
			{
				token: "tok-GGG777",
				secret: "sec-HHH888",
				access_token: "acc-III999",
				refresh_token: "ref-JJJ000",
				authorization: "Bearer KKK111",
			},
			"top-level",
		);
		const out = lines.join("");
		for (const s of ["GGG777", "HHH888", "III999", "JJJ000", "KKK111"]) {
			expect(out).not.toContain(s);
		}
		expect(JSON.parse(out).token).toBe("[redacted]");
	});
});
