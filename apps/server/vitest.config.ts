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
          // One database serves every integration file, and these suites reset
          // the schema and apply migrations. Running the files concurrently let
          // one drop the tables another was mid-way through using.
          fileParallelism: false,
        },
      },
      {
        // A46's capacity run: five participants saving for fifteen minutes with the real Docker
        // runner. Its own project so the gate suites stay fast; opt in with `pnpm test:capacity`.
        test: {
          name: "capacity",
          include: ["test/**/*.capacity.ts"],
          environment: "node",
          testTimeout: 1_800_000,
          hookTimeout: 300_000,
          fileParallelism: false,
        },
      },
      {
        // The M4 real-process proof: spawned companions and bridges, the real Docker runner.
        // Opt in with `pnpm test:e2e` (needs the database, Docker and a built workspace).
        test: {
          name: "e2e",
          include: ["test/**/*.e2e.ts"],
          environment: "node",
          testTimeout: 600_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
