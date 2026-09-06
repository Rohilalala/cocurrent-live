import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The trusted-check driver launches real child processes and the conformance
    // corpus walks every committed case; neither is a mocked process result.
    testTimeout: 60_000,
  },
});
