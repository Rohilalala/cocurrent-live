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
