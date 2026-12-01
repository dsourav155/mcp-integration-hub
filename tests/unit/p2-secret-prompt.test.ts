import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readSecret } from "../../src/core/prompt.js";

function tty() {
	const input = new PassThrough() as PassThrough & {
		isTTY: boolean;
		setRawMode: (on: boolean) => void;
		rawModes: boolean[];
	};
	input.isTTY = true;
	input.rawModes = [];
	input.setRawMode = (on) => void input.rawModes.push(on);
	const output = new PassThrough();
	let written = "";
	output.on("data", (c) => {
		written += c.toString();
	});
	return { input, output, written: () => written };
}

describe("p2 hidden secret prompt", () => {
	it("reads a typed secret without echoing it, with raw mode on then off", async () => {
		const t = tty();
		const result = readSecret("Token: ", t.input, t.output);
		t.input.write("ghp_ab");
		t.input.write("X\u007f"); // typo, then backspace
		t.input.write("cd\r");
		expect(await result).toBe("ghp_abcd");
		expect(t.written()).toContain("Token: ");
		expect(t.written()).not.toMatch(/ghp|abcd/);
		expect(t.input.rawModes).toEqual([true, false]);
	});

	it("rejects on Ctrl-C and restores the terminal", async () => {
		const t = tty();
		const result = readSecret("Token: ", t.input, t.output);
		t.input.write("ghp\u0003");
		await expect(result).rejects.toThrow(/cancelled/);
		expect(t.input.rawModes).toEqual([true, false]);
	});

	it("reads one line from a pipe when stdin is not a terminal", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const result = readSecret("Token: ", input, output);
		input.end("ghp_piped\n");
		expect(await result).toBe("ghp_piped");
	});

	it("rejects an empty secret", async () => {
		const input = new PassThrough();
		const result = readSecret("Token: ", input, new PassThrough());
		input.end("\n");
		await expect(result).rejects.toThrow(/empty/);
	});
});
