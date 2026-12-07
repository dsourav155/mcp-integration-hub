const MIN_DELAY_MS = 1000;

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

// Keeps the crawler polite: requests to one host run one at a time, and each
// starts at least `delayMs` (the site's Crawl-delay, never under 1 s) after
// the previous one started. Different hosts don't wait for each other.
// Hosts come from a short allow-list, so the map stays small.
export function createPoliteness(
	deps: { sleep?: (ms: number) => Promise<void> } = {},
) {
	const pause = deps.sleep ?? sleep;
	const hosts = new Map<string, { tail: Promise<void>; lastStart: number }>();

	return {
		run<T>(url: string, delayMs: number, task: () => Promise<T>): Promise<T> {
			// Lower-cased by URL; the scheme and port don't make it another site.
			const host = new URL(url).hostname;
			let state = hosts.get(host);
			if (!state) {
				state = {
					tail: Promise.resolve(),
					lastStart: Number.NEGATIVE_INFINITY,
				};
				hosts.set(host, state);
			}
			const gap = Math.max(MIN_DELAY_MS, delayMs);
			const slot = state;
			const result = slot.tail.then(async () => {
				// Timers can fire a little early: check the clock again after waking.
				for (
					let wait = slot.lastStart + gap - Date.now();
					wait > 0;
					wait = slot.lastStart + gap - Date.now()
				) {
					await pause(wait);
				}
				slot.lastStart = Date.now();
				return task();
			});
			// The next request waits for this one to finish, whether it worked or not.
			slot.tail = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
	};
}
