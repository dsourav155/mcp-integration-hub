import { monotonicFactory } from "ulid";

// Monotonic: ids made in the same millisecond still sort in creation order.
const ulid = monotonicFactory();

export function newId(): string {
	return ulid();
}
