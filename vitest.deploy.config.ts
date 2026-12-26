import { defineConfig } from "vitest/config";

// Tests for the self-hosted Express server in deploy/. They run on Node: the main suite
// (vitest.config.ts) runs in the Workers runtime, where Express can't.
export default defineConfig({
	test: {
		include: ["test/deploy/server.spec.ts"],
		environment: "node",
		testTimeout: 30000,
		hookTimeout: 30000,
	},
});
