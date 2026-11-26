import { describe, expect, test } from "vitest";
import { CURRENT_MS, fresh } from "../src/useApi.js";

const sent = { wall: 1_000_000, mono: 5_000 };
const after = (wall: number, mono: number) => ({ wall: sent.wall + wall, mono: sent.mono + mono });

describe("an answer counts as current only while both clocks agree it is recent (F2)", () => {
  test("current from the moment its read was sent until just before CURRENT_MS", () => {
    expect(fresh(sent, after(0, 0))).toBe(true);
    expect(fresh(sent, after(CURRENT_MS - 1, CURRENT_MS - 1))).toBe(true);
  });

  test("not current at CURRENT_MS by either clock", () => {
    expect(fresh(sent, after(CURRENT_MS, 0))).toBe(false);
    expect(fresh(sent, after(0, CURRENT_MS))).toBe(false);
  });

  test("an answer from the future by either clock is not current", () => {
    expect(fresh(sent, after(-1, 0))).toBe(false);
    expect(fresh(sent, after(-3_600_000, 10))).toBe(false);
    expect(fresh(sent, after(0, -1))).toBe(false);
  });
});
