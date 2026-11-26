import { describe, expect, test } from "vitest";
import { verdict, VERIFICATION } from "../src/pages/Room.js";
import type { VerificationState } from "../src/types.js";

const STATES = Object.keys(VERIFICATION) as VerificationState[];

describe("a verdict the page can't confirm is never green (CR-03)", () => {
  test("only a current complete pass is green", () => {
    expect(STATES.filter((s) => verdict(s, true).dot === "green")).toEqual(["complete_passed"]);
    expect(STATES.filter((s) => verdict(s, false).dot === "green")).toEqual([]);
  });

  test("a verdict that isn't current says so, and keeps the last known one in words", () => {
    for (const s of STATES) {
      const v = verdict(s, false);
      expect(v.word).toBe("Not current");
      expect(v.text).toContain(`Last known: ${VERIFICATION[s].word}.`);
      expect(v.text).not.toContain("The current combined work");
    }
  });
});
