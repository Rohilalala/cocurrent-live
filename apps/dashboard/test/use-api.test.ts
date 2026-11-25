import { describe, expect, test } from "vitest";
import { ApiError } from "../src/api.js";
import { afterError, isCurrent, LIVE_MS, unconfirmed, whileLoading } from "../src/useApi.js";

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

const T0 = 1_000_000;
const answered = {
  path: "/p/1/rooms/r",
  load: { state: "ready" as const, data: { n: 1 }, at: T0 },
};
const down = new ApiError("NETWORK", "", 0);

describe("a live read only speaks for the server while it can confirm its answer (CR-03)", () => {
  test("a recent answer is current; one older than two refresh intervals is not", () => {
    expect(isCurrent(answered.load, T0)).toBe(true);
    expect(isCurrent(answered.load, T0 + 2 * LIVE_MS - 1)).toBe(true);
    expect(isCurrent(answered.load, T0 + 2 * LIVE_MS)).toBe(false);
    expect(isCurrent({ state: "loading" }, T0)).toBe(false);
    expect(isCurrent({ state: "ready", data: 1 }, T0)).toBe(false);
  });

  test("a failed refresh keeps the answer on screen but takes away its authority", () => {
    const after = afterError(answered, answered.path, down, true);
    expect(after.load).toMatchObject({ state: "ready", data: { n: 1 }, unconfirmed: down });
    expect(isCurrent(after.load, T0)).toBe(false);
    // Still not current while the next refresh is in flight: only a new answer restores it.
    expect(isCurrent(whileLoading(after, answered.path).load, T0)).toBe(false);
  });

  test("going offline takes away authority at once, and keeps the first reason", () => {
    const offline = unconfirmed(answered, down);
    expect(isCurrent(offline.load, T0)).toBe(false);
    const again = new ApiError("INTERNAL", "", 500);
    expect(unconfirmed(offline, again)).toBe(offline);
    expect(unconfirmed({ path: "/x", load: { state: "loading" } }, down).load).toEqual({
      state: "loading",
    });
  });

  test("a refusal replaces the page: the person may no longer see it", () => {
    for (const code of ["NOT_FOUND", "FORBIDDEN"]) {
      const refused = new ApiError(code, "", 404);
      expect(afterError(answered, answered.path, refused, true).load).toEqual({
        state: "error",
        error: refused,
      });
    }
  });

  test("a read that is not live, or has no answer yet, shows the error as before", () => {
    expect(afterError(answered, answered.path, down, false).load).toEqual({
      state: "error",
      error: down,
    });
    expect(afterError({ path: "/x", load: { state: "loading" } }, "/x", down, true).load).toEqual({
      state: "error",
      error: down,
    });
    expect(afterError(answered, "/other", down, true)).toEqual({
      path: "/other",
      load: { state: "error", error: down },
    });
  });
});
