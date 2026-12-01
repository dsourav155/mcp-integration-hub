import { createHash } from "node:crypto";

// JSON with object keys sorted at every depth, so equal data always produces
// the same string (and the same hash) whatever order the provider sent it in.
export function canonicalJson(value: unknown): string {
	if (value instanceof Date) return JSON.stringify(value.toISOString());
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

export function sha256(text: string): Buffer {
	return createHash("sha256").update(text).digest();
}
