import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // Offline by default: no database, no network, no containers.
        test: { name: "unit", include: ["test/**/*.test.ts"], environment: "node" },
      },
      {
        // Opt in explicitly. Reports the missing prerequisite instead of
        // passing when COCURRENT_TEST_DATABASE_URL is unset.
        test: {
          name: "integration",
          include: ["test/**/*.integration.ts"],
          environment: "node",
          testTimeout: 30_000,
        },
      },
    ],
  },
});
