import { describe, expect, test } from "vitest";
import { checkLines } from "../src/pages/Room.js";

const at = "2026-11-26T14:02:00Z";
const last = (over: object = {}) => ({
  status: "passed",
  at,
  current: false,
  covers: ["Ana"],
  newer: ["Maya"],
  ...over,
});
const running = { state: "running" as const, since: at };

describe("the check line says whose work a result is about, and never reads as a pass of now", () => {
  test("a pass of earlier work names who saved since and what is happening", () => {
    const [first, second] = checkLines({ state: "pending", check: running, lastCheck: last() });
    expect(first).toMatch(
      /^The last finished check passed, at .+, before the latest save of Maya\.$/,
    );
    expect(second).toMatch(/^The newest work is being checked now, since /);
  });

  test("an older save running says the newest is next; waiting says since when, not how many", () => {
    expect(checkLines({ state: "stale", check: running, lastCheck: null })).toEqual([
      expect.stringMatching(/^An earlier save is being checked, .*; the newest work is next\.$/),
    ]);
    expect(
      checkLines({ state: "stale", check: { state: "waiting", since: at }, lastCheck: null }),
    ).toEqual([
      expect.stringMatching(/^The newest work is waiting to be checked, since [^0-9]*[0-9:]+/),
    ]);
  });

  test("several names, nobody newer, and a result about the work as it is", () => {
    const line = (over: object) =>
      checkLines({ state: "stale", check: null, lastCheck: last(over) })[0];
    expect(line({ newer: ["Maya", "Omar", "Li"] })).toContain("latest save of Maya, Omar and Li.");
    expect(line({ newer: [] })).toContain("on earlier work.");
    expect(line({ current: true, newer: [], status: "failed" })).toMatch(
      /failed, at .+, on the work as it is now\.$/,
    );
    expect(checkLines({ state: "pending", check: null, lastCheck: null })).toEqual([]);
  });
});
