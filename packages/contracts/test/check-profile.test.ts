import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkProfileDigest, type CheckProfile } from "../src/runnerjob.js";
import { validateCheckProfile } from "../src/validate.js";

const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../../specs/examples/check-profile.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

describe("validateCheckProfile", () => {
  it("accepts the reviewed example profile, which also has a digest", () => {
    expect(validateCheckProfile(EXAMPLE)).toEqual({ ok: true });
    expect(checkProfileDigest(EXAMPLE as unknown as CheckProfile)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses unknown properties and missing fields rather than removing or defaulting them", () => {
    const extra = validateCheckProfile({ ...EXAMPLE, approved: true });
    expect(extra.ok).toBe(false);
    const { commands: _commands, ...missing } = EXAMPLE;
    expect(validateCheckProfile(missing).ok).toBe(false);
    expect(validateCheckProfile("profile").ok).toBe(false);
  });
});

const HARNESS = JSON.parse(
  readFileSync(new URL("../../../demo/check-profile.json", import.meta.url), "utf8"),
) as Record<string, any>;

/** A deep copy of the trusted-harness profile with one change applied. */
function harnessWith(change: (p: Record<string, any>) => void): Record<string, any> {
  const copy = structuredClone(HARNESS);
  change(copy);
  return copy;
}

describe("validateCheckProfile: the closed trusted-harness container variant (M4)", () => {
  it("accepts the reviewed demo profile at its reviewed digest", () => {
    expect(validateCheckProfile(HARNESS)).toEqual({ ok: true });
    expect(checkProfileDigest(HARNESS as unknown as CheckProfile)).toBe(
      "0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387",
    );
  });

  it("accepts a customer's own check at every ceiling and none above it", () => {
    const ceilings = {
      timeoutMs: 600_000,
      maxOutputBytes: 1_048_576,
      memoryBytes: 4_294_967_296,
      cpus: 4,
      pids: 1024,
      tmpfsBytes: 2_147_483_648,
    };
    const customer = harnessWith((p) => {
      p.commands[0].checkId = "check.shop";
      p.commands[0].argv[0] = "/checks/run-check.mjs";
      p.commands[0].acceptanceIds = ["ac.cart", "ac.total"];
      Object.assign(p.limits, ceilings);
    });
    expect(validateCheckProfile(customer)).toEqual({ ok: true });
    for (const [key, max] of Object.entries(ceilings)) {
      const over = structuredClone(customer);
      over["limits"][key] = max + 1;
      expect(validateCheckProfile(over).ok, key).toBe(false);
    }
  });

  it("refuses a participant-selected command, image, weaker isolation or mixed variants", () => {
    const refused = [
      harnessWith((p) => (p.commands[0].executable = "/bin/sh")),
      harnessWith((p) => (p.commands[0].argv = ["-e", "process.exit(0)"])),
      harnessWith((p) => (p.commands[0].argv[0] = "/candidate/run.mjs")),
      harnessWith((p) => (p.commands[0].argv[0] = "/checks/../candidate/x.mjs")),
      harnessWith((p) => p.commands.push(structuredClone(p.commands[0]))),
      harnessWith((p) => (p.runnerImageDigest = "node:24")),
      harnessWith((p) => (p.limits.network = "host")),
      harnessWith((p) => (p.limits.user = "0:0")),
      harnessWith((p) => (p.limits.readOnlyRootfs = "false")),
      harnessWith((p) => (p.limits.capDrop = "NONE")),
      harnessWith((p) => (p.limits.memoryBytes = 4 * 1024 * 1024 * 1024 + 1)),
      harnessWith((p) => (p.limits.privileged = "true")),
      harnessWith((p) => delete p.limits.noNewPrivileges),
      harnessWith((p) => (p.commands[0].acceptanceIds = [])),
      harnessWith((p) => (p.commands[0].acceptanceIds = ["ac.email", "ac.email"])),
      // A pnpm command with container limits, and a harness command with pnpm limits.
      harnessWith((p) => (p.commands = structuredClone(EXAMPLE.commands))),
      harnessWith((p) => (p.limits = structuredClone(EXAMPLE.limits))),
    ];
    for (const [index, profile] of refused.entries()) {
      expect(validateCheckProfile(profile).ok, `case ${String(index)}`).toBe(false);
    }
  });
});
