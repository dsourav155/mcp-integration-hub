// Reads a tool result: errors are plain JSON; every successful result must be
// wrapped as untrusted data, and its JSON is taken from inside the wrapper.
const WRAPPED =
	/<untrusted-data source="[a-z-]+"(?: truncated="true")?>\n([\s\S]*)\n<\/untrusted-data>$/;

// Typed loosely like JSON.parse: the tests check the shape with assertions.
// biome-ignore lint/suspicious/noExplicitAny: same contract as JSON.parse
export function toolJson(result: unknown): any {
	const r = result as { isError?: boolean; content: { text: string }[] };
	const text = r.content[0]?.text ?? "";
	if (r.isError) return JSON.parse(text);
	const inner = text.match(WRAPPED)?.[1];
	if (inner === undefined) {
		throw new Error("tool output is not wrapped as untrusted data");
	}
	return JSON.parse(inner);
}
