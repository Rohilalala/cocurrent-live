import { describe, expect, test } from "vitest";
import {
  eventDelivery,
  failures,
  percentile,
  STABLE_ERROR_LIMIT_PCT,
  type LoadTenant,
} from "./support/pilot-load.js";

/** CC-023 driver arithmetic, offline: the numbers docs/CAPACITY.md reports rest on these. */

describe("percentile (nearest rank)", () => {
  test("is NaN without samples and the k-th smallest value otherwise", () => {
    expect(percentile([], 50)).toBeNaN();
    const values = [7, 1, 10, 3, 5, 2, 9, 4, 8, 6];
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 51)).toBe(6);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 100)).toBe(10);
    expect(percentile([42], 99)).toBe(42);
    expect(values[0]).toBe(7); // the input is not sorted in place
  });
});

describe("eventDelivery", () => {
  const roomA = {} as LoadTenant;
  const roomB = {} as LoadTenant;
  const a1 = { sessionId: "a1", tenant: roomA };
  const a2 = { sessionId: "a2", tenant: roomA };
  const b1 = { sessionId: "b1", tenant: roomB };

  test("pairs each admission with each room member's k-th receipt, and counts the gaps", () => {
    const run = {
      // a1's saves were admitted at 1000 and 2000; b1's at 1500.
      admits: new Map([
        ["a1", [1_000, 2_000]],
        ["b1", [1_500]],
      ]),
      receipts: new Map([
        // a1 saw both of its own events; a2 saw only the first; b1 saw its own.
        ["a1", new Map([["a1", [1_100, 2_300]]])],
        ["a2", new Map([["a1", [1_400]]])],
        ["b1", new Map([["b1", [1_600]]])],
      ]),
    };
    const all = eventDelivery(run, [a1, a2, b1], 0, Number.POSITIVE_INFINITY);
    expect(all).toMatchObject({ count: 4, missing: 1, unattributed: 0 });
    expect(all.p50).toBe(100); // delays 100, 300, 400, 100
    expect(all.p99).toBe(400);
    expect(all.mean).toBe(225);
    // Another room's saves are never expected of an observer, and the window bounds admissions.
    expect(eventDelivery(run, [a1, a2, b1], 1_500, 3_000)).toMatchObject({
      count: 2,
      missing: 1,
    });
  });

  test("reports receipts beyond the admissions it knows as unattributed", () => {
    const run = {
      admits: new Map([["a1", [1_000]]]),
      receipts: new Map([["a2", new Map([["a1", [1_200, 1_300]]])]]),
    };
    expect(eventDelivery(run, [a1, a2], 0, Number.POSITIVE_INFINITY)).toMatchObject({
      count: 1,
      missing: 1, // a1 never saw its own
      unattributed: 1,
    });
  });
});

/** A run result with one stable and one ladder step. */
const result = (stableError: number, overrides: Partial<{ scrapes: number; missing: number }>) => ({
  counters: { leaks: 0, duplicateEvents: 0, scrapeFailures: overrides.scrapes ?? 0 },
  phases: [
    {
      phase: "stable",
      drain: { eventDelivery: { missing: overrides.missing ?? 0 } },
      steps: [
        { step: "five-sessions", errorRate: stableError, refusedSaves: 3 },
        { step: "five-sessions:cold", errorRate: 9, refusedSaves: 3 },
      ],
    },
    {
      phase: "ladder",
      drain: { eventDelivery: { missing: 0 } },
      steps: [{ step: "t64x3", errorRate: 40, refusedSaves: 0 }],
    },
  ],
});

describe("failures", () => {
  test("passes a stable phase at the limit and fails one above it", () => {
    expect(failures(result(STABLE_ERROR_LIMIT_PCT, {}))).toEqual([]);
    expect(failures(result(0.6, {}))).toEqual([
      "stable five-sessions: 0.6 % of requests failed (limit 0.5 %), 3 refused saves",
    ]);
    // The run that passed with 6,379 refused saves had about 5 % errors in every step.
    expect(failures(result(5, {}))).toHaveLength(1);
  });

  test("fails on a failed scrape and on an undelivered save", () => {
    expect(failures(result(0, { scrapes: 1, missing: 2 }))).toEqual([
      "1 /metrics scrapes failed: server-side evidence is incomplete",
      "stable: 2 admitted saves never delivered",
    ]);
  });
});
