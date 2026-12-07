import { defineConfig } from "vitest/config";

// `make chaos` only: one case at a time, each allowed several minutes.
export default defineConfig({
	test: {
		include: ["tests/chaos/**/*.test.ts"],
		fileParallelism: false,
		testTimeout: 300_000,
		hookTimeout: 120_000,
	},
});
