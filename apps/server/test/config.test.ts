import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("configuration", () => {
  it("reports a missing database URL as a problem instead of inventing one", () => {
    const { config, problems } = loadConfig({});
    expect(config.databaseUrl).toBeNull();
    expect(problems.map((p) => p.variable)).toContain("COCURRENT_DATABASE_URL");
  });

  it("treats an empty database URL as absent", () => {
    expect(loadConfig({ COCURRENT_DATABASE_URL: "" }).config.databaseUrl).toBeNull();
  });

  it("binds the private interface by default", () => {
    expect(loadConfig({}).config.host).toBe("127.0.0.1");
  });

  it("uses this worktree's reserved development port by default", () => {
    // coordination/WORKTREES.md reserves 4310 for aditya.
    expect(loadConfig({}).config.port).toBe(4310);
  });

  it("accepts a complete environment without problems", () => {
    const { config, problems } = loadConfig({
      COCURRENT_DATABASE_URL: "postgresql://u:p@127.0.0.1:5433/cocurrent",
      COCURRENT_HOST: "127.0.0.1",
      COCURRENT_PORT: "4310",
    });
    expect(problems).toEqual([]);
    expect(config.port).toBe(4310);
  });

  it("rejects a non-integer or non-positive numeric setting", () => {
    for (const port of ["0", "-1", "80.5", "eighty"]) {
      const { problems } = loadConfig({
        COCURRENT_DATABASE_URL: "postgresql://u:p@127.0.0.1:5433/c",
        COCURRENT_PORT: port,
      });
      expect(
        problems.map((p) => p.variable),
        `port ${port}`,
      ).toContain("COCURRENT_PORT");
    }
  });

  it("names statements unless COCURRENT_DB_STATEMENT_NAMES is off, and refuses other values", () => {
    expect(loadConfig({}).config.statementNames).toBe(true);
    expect(loadConfig({ COCURRENT_DB_STATEMENT_NAMES: "on" }).config.statementNames).toBe(true);
    expect(loadConfig({ COCURRENT_DB_STATEMENT_NAMES: "off" }).config.statementNames).toBe(false);
    for (const value of ["OFF", "false", "0"]) {
      const { problems } = loadConfig({ COCURRENT_DB_STATEMENT_NAMES: value });
      expect(
        problems.map((p) => p.variable),
        value,
      ).toContain("COCURRENT_DB_STATEMENT_NAMES");
    }
  });

  it("bounds the request body and timeout by default", () => {
    const { config } = loadConfig({});
    expect(config.maxBodyBytes).toBe(1_048_576);
    expect(config.requestTimeoutMs).toBe(15_000);
  });
});
