import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";

const MIGRATIONS_DIR = fileURLToPath(
	new URL("../../migrations", import.meta.url),
);

// Runs every pending migration (up) or rolls every applied one back (down).
// Holds node-pg-migrate's advisory lock, so two processes never migrate at once.
export async function migrate(
	databaseUrl: string,
	direction: "up" | "down",
): Promise<void> {
	await runner({
		databaseUrl,
		dir: MIGRATIONS_DIR,
		direction,
		count: Number.POSITIVE_INFINITY,
		migrationsTable: "pgmigrations",
		checkOrder: true,
		log: () => {},
	});
}
