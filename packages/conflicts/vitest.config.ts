import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each case builds real TypeScript programs and runs git merge-file.
    testTimeout: 60_000,
  },
});
