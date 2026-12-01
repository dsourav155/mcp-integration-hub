export interface BackoffPolicy {
	baseMs: number;
	maxMs: number;
	/** Fraction of spread either side of the exponential value. Default 0.2. */
	jitter?: number;
	random?: () => number;
}

// base × 2^attempt, spread ±jitter so many clients that failed together don't
// all retry at the same instant, and capped at maxMs.
export function backoffMs(attempt: number, policy: BackoffPolicy): number {
	const { baseMs, maxMs, jitter = 0.2, random = Math.random } = policy;
	const exponential = baseMs * 2 ** Math.min(attempt, 30);
	const spread = 1 - jitter + 2 * jitter * random();
	return Math.min(maxMs, Math.round(exponential * spread));
}
