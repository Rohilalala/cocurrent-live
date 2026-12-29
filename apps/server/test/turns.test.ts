import { getEventListeners } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { Turns } from "../src/collab/turns.js";
import { resolveConcurrentChecks } from "../src/pilot-serve-cli.js";

async function line(places: number, asks: readonly (readonly [string, string])[]) {
  const turns = new Turns(places);
  const order: string[] = [];
  const releases: (() => void)[] = [];
  for (const [company, room] of asks) {
    void turns.take(company, room).then((release) => {
      if (release === null) return;
      order.push(room);
      releases.push(release);
    });
  }
  const drain = async () => {
    for (let i = 0; i < asks.length; i += 1) {
      await Promise.resolve();
      releases[i]?.();
    }
    await Promise.resolve();
  };
  return { turns, order, releases, drain };
}

const of = (v?: string) =>
  resolveConcurrentChecks(v === undefined ? {} : { COCURRENT_COLLAB_CONCURRENT_CHECKS: v });

/** The line for the host's runner places (PLAN §7.10). */
describe("turns", () => {
  test("companies take turns, then rooms within a company, longest waiting first", async () => {
    const { order, drain } = await line(1, [
      ["a", "a1"],
      ["a", "a2"],
      ["a", "a3"],
      ["b", "b1"],
      ["b", "b2"],
      ["c", "c1"],
    ]);
    await drain();
    expect(order).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
  });

  test("the gauges count who waits and for how long, never whose", async () => {
    vi.useFakeTimers();
    try {
      const { turns } = await line(1, [
        ["a", "a1"],
        ["b", "b1"],
        ["b", "b2"],
      ]);
      vi.advanceTimersByTime(90_000);
      expect(turns.backlog()).toEqual({ waiting: 2, oldestSeconds: 90 });
      turns.close();
      expect(turns.backlog()).toEqual({ waiting: 0, oldestSeconds: 0 });
      expect(await turns.take("a", "a9")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a waiter that gives up leaves the line, and a place returned twice is returned once", async () => {
    const turns = new Turns(1);
    const first = await turns.take("a", "a1");
    const leaving = new AbortController();
    const second = turns.take("a", "a2", leaving.signal);
    expect(turns.of("a2")?.state).toBe("waiting");
    leaving.abort();
    expect(await second).toBeNull();
    expect(turns.of("a2")).toBeUndefined();
    first?.();
    first?.();
    await turns.take("a", "a3");
    expect(turns.of("a3")?.state).toBe("running");
    void turns.take("a", "a4");
    expect(turns.of("a4")?.state).toBe("waiting");
  });

  test("a request leaves nothing on its signal once it is out of the line", async () => {
    const turns = new Turns(1);
    const leaving = new AbortController();
    const listeners = () => getEventListeners(leaving.signal, "abort").length;
    const first = await turns.take("a", "a1", leaving.signal);
    expect(listeners()).toBe(0);
    const second = turns.take("a", "a2", leaving.signal);
    expect(listeners()).toBe(1);
    first?.();
    await second;
    expect(listeners()).toBe(0);
    const third = turns.take("a", "a3", leaving.signal);
    turns.close();
    await third;
    expect(listeners()).toBe(0);
  });

  test("how many run at once is one setting, default 1; nonsense is refused", () => {
    expect([of(), of(""), of("1"), of("32")]).toEqual([1, 1, 1, 32]);
    for (const bad of ["0", "33", "-1", "1.5", "2x", " 2", "1e1", "many"]) {
      expect(of(bad), bad).toBeNull();
    }
  });
});
