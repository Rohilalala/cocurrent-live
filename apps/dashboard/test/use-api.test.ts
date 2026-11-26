import { describe, expect, test } from "vitest";
import { whileLoading } from "../src/useApi.js";

describe("what a read shows while it loads", () => {
  test("a reload of the same path keeps the last answer, so open dialogs stay open", () => {
    const ready = { path: "/p/1/teams", load: { state: "ready" as const, data: { n: 1 } } };
    expect(whileLoading(ready, "/p/1/teams")).toBe(ready);
  });

  test("a new path starts from loading, never another path's data", () => {
    const ready = { path: "/p/1/teams", load: { state: "ready" as const, data: { n: 1 } } };
    expect(whileLoading(ready, "/p/2/teams")).toEqual({
      path: "/p/2/teams",
      load: { state: "loading" },
    });
  });

  test("after an error a reload shows loading again", () => {
    const failed = {
      path: "/p/1",
      load: { state: "error" as const, error: new Error("x") as never },
    };
    expect(whileLoading(failed, "/p/1")).toEqual({ path: "/p/1", load: { state: "loading" } });
  });
});
