type Input = NodeJS.ReadableStream & {
	isTTY?: boolean;
	setRawMode?: (on: boolean) => unknown;
};

// Reads one line without echoing it. In a terminal, raw mode stops the
// characters appearing on screen (and in scrollback); from a pipe, it reads
// the first line. Ctrl-C cancels and the terminal is always restored.
export function readSecret(
	prompt: string,
	input: Input,
	output: NodeJS.WritableStream,
): Promise<string> {
	output.write(prompt);
	const tty = input.isTTY === true && typeof input.setRawMode === "function";
	return new Promise((resolve, reject) => {
		let value = "";
		let done = false;
		const finish = (err?: Error) => {
			if (done) return;
			done = true;
			input.removeListener("data", onData);
			input.removeListener("end", onEnd);
			if (tty) input.setRawMode?.(false);
			input.pause();
			output.write("\n");
			if (err) reject(err);
			else if (value === "") reject(new Error("empty secret"));
			else resolve(value);
		};
		const onData = (chunk: Buffer | string) => {
			for (const ch of chunk.toString()) {
				if (ch === "\r" || ch === "\n") return finish();
				if (ch === "\u0003") return finish(new Error("cancelled"));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else value += ch;
			}
		};
		const onEnd = () => finish();
		if (tty) input.setRawMode?.(true);
		input.on("data", onData);
		input.on("end", onEnd);
		input.resume();
	});
}
