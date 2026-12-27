import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/pilot-serve-cli.js";
import { createPool } from "../src/pool.js";

vi.mock("../src/pool.js", { spy: true });

const made: string[] = [];
const folder = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/**
 * CC-005: the shipped entry point refuses to start without an explicit verification decision.
 * Every case exits 2 BEFORE touching the database: the URL below points at a closed port, so a
 * process that went on to migrate would reject instead of returning 2.
 */

const KEYS = [
  "COCURRENT_DATABASE_URL",
  "COCURRENT_PILOT_ENABLED",
  "COCURRENT_PILOT_DATA_DIR",
  "COCURRENT_CHECKS_SOCKET",
  "COCURRENT_CHECKS_FILE",
  "COCURRENT_COLLAB_VERIFICATION",
  "COCURRENT_REQUEST_TIMEOUT_MS",
  "COCURRENT_DB_STATEMENT_NAMES",
  "COCURRENT_RELEASE_ID",
  "COCURRENT_OPERATOR_PORT",
  "COCURRENT_OPERATOR_HOST",
  "COCURRENT_PILOT_TRUST_PROXY",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

async function start(env: Partial<Record<(typeof KEYS)[number], string>>) {
  const dir = folder("cc005-serve-");
  process.env.COCURRENT_DATABASE_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";
  process.env.COCURRENT_PILOT_ENABLED = "1";
  process.env.COCURRENT_PILOT_DATA_DIR = dir;
  delete process.env.COCURRENT_CHECKS_SOCKET;
  delete process.env.COCURRENT_CHECKS_FILE;
  delete process.env.COCURRENT_COLLAB_VERIFICATION;
  delete process.env.COCURRENT_REQUEST_TIMEOUT_MS;
  delete process.env.COCURRENT_DB_STATEMENT_NAMES;
  delete process.env.COCURRENT_RELEASE_ID;
  delete process.env.COCURRENT_OPERATOR_PORT;
  delete process.env.COCURRENT_OPERATOR_HOST;
  Object.assign(process.env, env);
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const code = await main();
  return { code, stderr, dir };
}

describe("pilot-serve-cli verification composition (CC-005)", () => {
  it("refuses to start with neither a runner config nor the explicit opt-out", async () => {
    const { code, stderr } = await start({});
    expect(code).toBe(2);
    expect(stderr).toMatch(/COCURRENT_CHECKS_SOCKET/);
    expect(stderr).toMatch(/COCURRENT_COLLAB_VERIFICATION=off/);
  });

  it("accepts only the exact word off as the opt-out", async () => {
    for (const value of ["0", "OFF", "false", "disabled", " off"]) {
      const { code } = await start({ COCURRENT_COLLAB_VERIFICATION: value });
      expect(code, value).toBe(2);
    }
  });

  it("refuses both at once rather than guessing which was meant", async () => {
    const { code, stderr } = await start({
      COCURRENT_CHECKS_SOCKET: "/run/cocurrent/checks.sock",
      COCURRENT_COLLAB_VERIFICATION: "off",
    });
    expect(code).toBe(2);
    expect(stderr).toMatch(/not both/);
  });

  it("takes an absolute socket path and nothing else as the service", async () => {
    for (const value of ["", "checks.sock", "./checks.sock"]) {
      const { code, stderr } = await start({ COCURRENT_CHECKS_SOCKET: value });
      expect(code, value).toBe(2);
      expect(stderr, value).toMatch(/COCURRENT_CHECKS_SOCKET/);
    }
    // The checks file's variable belongs to the service: naming it here turns nothing on.
    expect((await start({ COCURRENT_CHECKS_FILE: "/etc/checks.json" })).code).toBe(2);
    // The service need not be up yet: the start goes on to the closed database port.
    await expect(start({ COCURRENT_CHECKS_SOCKET: "/tmp/nobody.sock" })).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });

  it("refuses a request timeout that is not a positive integer", async () => {
    for (const value of ["0", "-1", "1.5", "abc"]) {
      const { code, stderr } = await start({
        COCURRENT_COLLAB_VERIFICATION: "off",
        COCURRENT_REQUEST_TIMEOUT_MS: value,
      });
      expect(code, value).toBe(2);
      expect(stderr, value).toMatch(/COCURRENT_REQUEST_TIMEOUT_MS/);
    }
  });

  it("refuses a statement-names value that is neither on nor off", async () => {
    const { code, stderr } = await start({
      COCURRENT_COLLAB_VERIFICATION: "off",
      COCURRENT_DB_STATEMENT_NAMES: "OFF",
    });
    expect(code).toBe(2);
    expect(stderr).toMatch(/COCURRENT_DB_STATEMENT_NAMES/);
  });

  it("builds its pool with statement names off when told to", async () => {
    // Every setting is valid, so this one start goes on to the closed database port and rejects.
    await expect(
      start({ COCURRENT_COLLAB_VERIFICATION: "off", COCURRENT_DB_STATEMENT_NAMES: "off" }),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(createPool).toHaveBeenLastCalledWith(expect.any(String), false);
  });

  it("refuses a release id that is not one bounded token (CC-016: it is a log field and a label)", async () => {
    for (const value of ["has space", 'quo"te', "-leading", "line\nbreak", "x".repeat(129)]) {
      const { code, stderr } = await start({
        COCURRENT_COLLAB_VERIFICATION: "off",
        COCURRENT_RELEASE_ID: value,
      });
      expect(code, value).toBe(2);
      expect(stderr, value).toMatch(/COCURRENT_RELEASE_ID/);
    }
  });

  it("refuses an operator port that is not a port or is the public one, and an open operator host", async () => {
    for (const value of ["0", "65536", "1.5", "abc", "4319"]) {
      const { code, stderr } = await start({
        COCURRENT_COLLAB_VERIFICATION: "off",
        COCURRENT_OPERATOR_PORT: value,
      });
      expect(code, value).toBe(2);
      expect(stderr, value).toMatch(/COCURRENT_OPERATOR_PORT/);
    }
    for (const value of ["localhost", "10.0.0.5", "::", " 0.0.0.0"]) {
      const { code, stderr } = await start({
        COCURRENT_COLLAB_VERIFICATION: "off",
        COCURRENT_OPERATOR_PORT: "4329",
        COCURRENT_OPERATOR_HOST: value,
      });
      expect(code, value).toBe(2);
      expect(stderr, value).toMatch(/COCURRENT_OPERATOR_HOST/);
    }
  });

  it("refuses an over-broad proxy trust before migrating", async () => {
    const { code, stderr } = await start({
      COCURRENT_COLLAB_VERIFICATION: "off",
      COCURRENT_PILOT_TRUST_PROXY: "0.0.0.0/0",
    });
    expect(code).toBe(2);
    expect(stderr).toMatch(/COCURRENT_PILOT_TRUST_PROXY/);
  });
});
