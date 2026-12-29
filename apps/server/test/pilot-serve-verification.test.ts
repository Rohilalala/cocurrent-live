import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalHash } from "@cocurrent/contracts";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/pilot-serve-cli.js";
import { createPool } from "../src/pool.js";
import { DEMO_PROFILE } from "./support/m4-fixture.js";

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
  "COCURRENT_COLLAB_RUNNER_CONFIG",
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
  delete process.env.COCURRENT_COLLAB_RUNNER_CONFIG;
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

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";

const INVENTORY = [{ path: "x", sha256: "0".repeat(64) }];
const profileFor = (files: { path: string; sha256: string }[], profileId?: string) => ({
  ...DEMO_PROFILE,
  ...(profileId === undefined ? {} : { profileId }),
  fixtureDigest: canonicalHash({ version: "demo-trusted-inventory-1", files }),
});

function entry(dir: string, overrides: Record<string, unknown> = {}) {
  return {
    pilotProjectId: PROJECT,
    baselineRef: "refs/heads/main",
    baselineRepository: dir,
    trustedRoot: dir,
    trustedInventory: INVENTORY,
    privateRoot: join(dir, "private"),
    imageRef: `node@${String(DEMO_PROFILE.runnerImageDigest)}`,
    profile: profileFor(INVENTORY),
    ...overrides,
  };
}

let written = 0;
function listFile(dir: string, list: unknown): string {
  written += 1;
  const path = join(dir, `runner-config-${String(written)}.json`);
  writeFileSync(path, JSON.stringify(list));
  return path;
}

const configFile = (dir: string, overrides: Record<string, unknown>) =>
  listFile(dir, [entry(dir, overrides)]);

describe("pilot-serve-cli verification composition (CC-005)", () => {
  it("refuses to start with neither a runner config nor the explicit opt-out", async () => {
    const { code, stderr } = await start({});
    expect(code).toBe(2);
    expect(stderr).toMatch(/COCURRENT_COLLAB_RUNNER_CONFIG/);
    expect(stderr).toMatch(/COCURRENT_COLLAB_VERIFICATION=off/);
  });

  it("accepts only the exact word off as the opt-out", async () => {
    for (const value of ["0", "OFF", "false", "disabled", " off"]) {
      const { code } = await start({ COCURRENT_COLLAB_VERIFICATION: value });
      expect(code, value).toBe(2);
    }
  });

  it("refuses both at once rather than guessing which was meant", async () => {
    const dir = folder("cc005-cfg-");
    const { code, stderr } = await start({
      COCURRENT_COLLAB_RUNNER_CONFIG: configFile(dir, {}),
      COCURRENT_COLLAB_VERIFICATION: "off",
    });
    expect(code).toBe(2);
    expect(stderr).toMatch(/not both/);
  });

  it("refuses an unreadable, malformed or unpinned runner config", async () => {
    const dir = folder("cc005-cfg-");
    const malformed = join(dir, "malformed.json");
    writeFileSync(malformed, "{");
    for (const [path, pattern] of [
      [join(dir, "absent.json"), /runner config/],
      [malformed, /runner config/],
      [configFile(dir, { imageRef: "node:24" }), /imageRef/],
      [configFile(dir, { baselineRepository: "relative/path" }), /baselineRepository/],
    ] as const) {
      const { code, stderr } = await start({ COCURRENT_COLLAB_RUNNER_CONFIG: path });
      expect(code, path).toBe(2);
      expect(stderr, path).toMatch(pattern);
    }
  });

  it("refuses a runner config naming a baseline or trusted root that does not exist", async () => {
    const dir = folder("cc005-cfg-");
    for (const key of ["baselineRepository", "trustedRoot"]) {
      const { code, stderr } = await start({
        COCURRENT_COLLAB_RUNNER_CONFIG: configFile(dir, { [key]: join(dir, "missing") }),
      });
      expect(code, key).toBe(2);
      expect(stderr, key).toMatch(new RegExp(`${key} is not a directory`));
    }
  });

  it("refuses a checks file that is not a list of one entry per project and per check", async () => {
    const dir = folder("cc012-cfg-");
    const second = { pilotProjectId: OTHER_PROJECT };
    const otherProfile = profileFor(INVENTORY, "profile.other");
    for (const [path, pattern] of [
      [listFile(dir, entry(dir)), /must be a list/],
      [
        listFile(dir, [entry(dir), entry(dir, { profile: otherProfile })]),
        /two entries for project/,
      ],
      [listFile(dir, [entry(dir), entry(dir, second)]), /two entries with one check digest/],
      [listFile(dir, ["entry"]), /must be objects/],
      [configFile(dir, { pilotProjectId: "not-a-project" }), /pilotProjectId/],
      [configFile(dir, { pilotProjectId: undefined }), /pilotProjectId/],
      [configFile(dir, { trustedInventory: [] }), /trustedInventory/],
      [configFile(dir, { trustedInventory: [{ path: 1 }] }), /trustedInventory/],
      [configFile(dir, { profile: { profileId: "x" } }), /not a valid check profile/],
      [configFile(dir, { privateRoot: "relative" }), /privateRoot/],
      // The paths the runner's verifier refuses, then what its gate refuses on every run.
      ...["./x", "a//b", "a/../b", "/x", "a\\b", "c:x", ""].map((bad) => {
        const files = [{ path: bad, sha256: "0".repeat(64) }];
        return [
          configFile(dir, { trustedInventory: files, profile: profileFor(files) }),
          /must be a plain path/,
        ] as const;
      }),
      [configFile(dir, { trustedInventory: [...INVENTORY, ...INVENTORY] }), /lists x twice/],
      [configFile(dir, { trustedInventory: [{ path: "x", sha256: "AB" }] }), /sha256 of x/],
      [configFile(dir, { imageRef: `node@sha256:${"b".repeat(64)}` }), /image the profile names/],
      [configFile(dir, { profile: DEMO_PROFILE }), /fixtureDigest/],
      ...[
        undefined,
        "main",
        "refs/tags/v1",
        "refs/heads/",
        "refs/heads/-x/..",
        "refs/heads/a..b",
        "refs/heads/a b",
        "refs/heads/a@{1}",
        "refs/heads/a~1",
        "refs/heads/a^",
        "refs/heads/a.lock",
        "--all",
      ].map((ref) => [configFile(dir, { baselineRef: ref }), /baselineRef/] as const),
    ] as const) {
      const { code, stderr } = await start({ COCURRENT_COLLAB_RUNNER_CONFIG: path });
      expect(code, path).toBe(2);
      expect(stderr, path).toMatch(pattern);
    }
    // Two projects with their own checks, and an empty list (before the first project exists),
    // are accepted: the start goes on to the closed database port.
    for (const list of [
      [entry(dir), entry(dir, { ...second, profile: otherProfile })],
      [],
      [entry(dir, { baselineRef: "refs/heads/release/1.x" })],
    ]) {
      await expect(start({ COCURRENT_COLLAB_RUNNER_CONFIG: listFile(dir, list) })).rejects.toThrow(
        /ECONNREFUSED/,
      );
    }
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
