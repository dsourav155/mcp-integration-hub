const THRESHOLD = 3;
const OPEN_MS = 30 * 60_000;

export class CircuitOpen extends Error {
	override name = "CircuitOpen";
}

interface Circuit {
	failures: number;
	openedAt: number;
	probing: boolean;
}

// One circuit per host. Closed: requests go through. After 3 failures in a
// row it opens and refuses requests without touching the host for 30
// minutes; then one probe is let through (half-open). A successful probe
// closes it; a failed one opens it for another 30 minutes. Kept in memory:
// the worker is long-lived, and a restart costs at most 3 more failures.
export function createBreaker(deps: { now?: () => number } = {}) {
	const now = deps.now ?? Date.now;
	const circuits = new Map<string, Circuit>();

	return {
		async run<T>(url: string, task: () => Promise<T>): Promise<T> {
			const host = new URL(url).hostname;
			let c = circuits.get(host);
			if (!c) {
				c = { failures: 0, openedAt: 0, probing: false };
				circuits.set(host, c);
			}
			const open = c.failures >= THRESHOLD;
			if (open && (c.probing || now() - c.openedAt < OPEN_MS)) {
				throw new CircuitOpen(
					`${host} is paused after ${c.failures} failures in a row`,
				);
			}
			c.probing = open;
			try {
				const result = await task();
				c.failures = 0;
				return result;
			} catch (err) {
				c.failures++;
				if (c.failures >= THRESHOLD) c.openedAt = now();
				throw err;
			} finally {
				c.probing = false;
			}
		},
	};
}
