import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The suite reads committed fixtures from the repository root; it performs
    // no network access and starts no server.
    environment: "node",
  },
});
