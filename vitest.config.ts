import { configDefaults, defineConfig } from "vitest/config";

// The chaos suite (tests/chaos) restarts the local database and kills
// processes, so it only runs through `make chaos`.
export const config = defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "tests/chaos/**"],
	},
});

export default config;
