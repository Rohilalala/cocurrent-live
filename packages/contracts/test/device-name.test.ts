import { describe, expect, test } from "vitest";
import { cleanDeviceName, deviceNameProblem } from "../src/pilot.js";

/** The connector builds its default name from a user and a folder name: it must never be refused. */
describe("device names", () => {
  test("a cleaned default always passes, whatever the folder was called", () => {
    for (const raw of [
      "ana-project",
      "Zoë-Résumé",
      "علی-پروژه‌ها",
      "dev-👨‍💻",
      "a-b‮c",
      "x-\u0000\n\r",
      "-",
      "​‮",
      "",
      `u-${"é".repeat(200)}`,
      `u-${"𝒜".repeat(100)}`,
    ]) {
      const name = cleanDeviceName(raw);
      expect([raw, deviceNameProblem(name)]).toEqual([raw, null]);
      expect(name.length).toBeLessThanOrEqual(120);
      expect(name.isWellFormed()).toBe(true);
    }
  });

  test("it keeps letters of every script and drops only what cannot be shown", () => {
    expect(cleanDeviceName("आदित्य-山田-Анна")).toBe("आदित्य-山田-Анна");
    expect(cleanDeviceName("a‮b\u0000c")).toBe("abc");
    expect(cleanDeviceName("​")).toBe("device");
  });
});
