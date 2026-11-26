import { describe, expect, test } from "vitest";
import { ApiError } from "../src/api.js";
import { actionControl, type ActionState } from "../src/useApi.js";

/** A run the test settles when it chooses. */
function held<R>() {
  let resolve!: (r: R) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<R>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function control() {
  const states: ActionState[] = [];
  const runs: ReturnType<typeof held<string>>[] = [];
  const actions = actionControl((s) => states.push(s));
  const c = {
    run: (_what: string) =>
      actions.run(() => {
        const h = held<string>();
        runs.push(h);
        return h.promise;
      }),
    dispose: actions.dispose,
  };
  return { c, states, runs, last: () => states.at(-1) };
}

const FAILED = new ApiError("INTERNAL", "", 500);

describe("an action's outcome lands only for its newest run, and never after the page is gone", () => {
  test("one run: busy, then its result; a failure shows its error and resolves undefined", async () => {
    const { c, runs, last } = control();
    const first = c.run("a");
    expect(last()).toEqual({ busy: true, error: null });
    runs[0]?.resolve("done");
    await expect(first).resolves.toBe("done");
    expect(last()).toEqual({ busy: false, error: null });
    const second = c.run("b");
    runs[1]?.reject(FAILED);
    await expect(second).resolves.toBeUndefined();
    expect(last()).toEqual({ busy: false, error: FAILED });
  });

  test("an older run that lands after a newer one started resolves undefined and changes nothing", async () => {
    const { c, runs, states, last } = control();
    const older = c.run("retire a");
    const newer = c.run("retire b");
    runs[1]?.resolve("view after b");
    await expect(newer).resolves.toBe("view after b");
    const seen = states.length;
    runs[0]?.resolve("view after a");
    await expect(older).resolves.toBeUndefined();
    expect(states.length).toBe(seen);
    expect(last()).toEqual({ busy: false, error: null });
  });

  test("busy stays on while the newest run is out, whatever an older one does", async () => {
    const { c, runs, last } = control();
    const older = c.run("a");
    void c.run("b");
    runs[0]?.reject(FAILED);
    await older;
    expect(last()).toEqual({ busy: true, error: null });
  });

  test("a run that finishes after the page is gone resolves undefined and shows nothing", async () => {
    for (const settle of ["resolve", "reject"] as const) {
      const { c, runs, states } = control();
      const pending = c.run("create");
      c.dispose();
      const seen = states.length;
      if (settle === "resolve") runs[0]?.resolve("made");
      else runs[0]?.reject(FAILED);
      await expect(pending).resolves.toBeUndefined();
      expect([settle, states.length]).toEqual([settle, seen]);
    }
  });

  test("search: the reply for an older query never replaces the newer query's results", async () => {
    const { c, runs } = control();
    const ab = c.run("ab");
    const abc = c.run("abc");
    runs[1]?.resolve("hits for abc");
    runs[0]?.resolve("hits for ab");
    await expect(abc).resolves.toBe("hits for abc");
    await expect(ab).resolves.toBeUndefined();
  });
});
