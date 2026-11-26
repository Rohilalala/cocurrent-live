import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CHECK_MS,
  CURRENT_MS,
  LIVE_MS,
  startRead,
  type Browser,
  type Load,
} from "../src/useApi.js";

/** A request the test answers when it chooses; `aborted` once the reader gives up on it. */
interface Held {
  readonly path: string;
  readonly answer: (status: number, body: unknown) => void;
  aborted: boolean;
  answered: boolean;
}

let held: Held[] = [];
let shown: Load<unknown>[] = [];
let tab: { visible: boolean; online: boolean; changed: (() => void) | null };

const browser: Browser = {
  visible: () => tab.visible,
  online: () => tab.online,
  watch: (fn) => {
    tab.changed = fn;
    return () => {
      tab.changed = null;
    };
  },
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  held = [];
  shown = [];
  tab = { visible: true, online: true, changed: null };
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const h: Held = {
            path: url.replace("/pilot/v1", ""),
            answer: (status, body) => {
              h.answered = true;
              resolve(new Response(JSON.stringify(body), { status }));
            },
            aborted: false,
            answered: false,
          };
          init.signal?.addEventListener("abort", () => {
            h.aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
          held.push(h);
        }),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const PATH = "/projects/p/rooms/r";
const OK = (data: unknown) => ({ ok: true, data });
const FAILED = { ok: false, error: { code: "INTERNAL", message: "x" } };
const GONE = { ok: false, error: { code: "NOT_FOUND", message: "x" } };
const open = () => held.filter((h) => !h.aborted && !h.answered);
const last = () => shown.at(-1);
const reads = () => held.length;
/** Answers the newest open read, then lets its promise settle. */
async function answerLatest(status: number, body: unknown): Promise<void> {
  const h = open().at(-1);
  if (h === undefined) throw new Error("no open read");
  h.answer(status, body);
  await vi.advanceTimersByTimeAsync(0);
}
const start = (live = true) => startRead(PATH, live, (load) => shown.push(load), browser);
const isCurrent = () => {
  const l = last();
  return l?.state === "ready" && l.current;
};

describe("a live answer stops being current on its own, 30 s after its request started (F1)", () => {
  test("an answer that took 10 s is current until 30 s after it was asked for, not after it arrived", async () => {
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    await answerLatest(200, OK({ n: 1 }));
    expect(isCurrent()).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * LIVE_MS - 10_000 - 1);
    expect(isCurrent()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isCurrent()).toBe(false);
  });

  test("with no tick and no render, its own timer ends currency 30 s after the request", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    // The interval is real here and never fires within the test: only the expiry can do it.
    const reader = start();
    await vi.advanceTimersByTimeAsync(10_500);
    await answerLatest(200, OK({ n: 1 }));
    const before = shown.length;
    await vi.advanceTimersByTimeAsync(2 * LIVE_MS - 10_500 - 1);
    expect([shown.length, isCurrent()]).toEqual([before, true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(isCurrent()).toBe(false);
    reader.dispose();
  });

  test("a live page asks again every 15 s", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(2);
  });

  test("an answer is dated when its read was sent, not when it arrived", async () => {
    const sent = Date.now();
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    await answerLatest(200, OK({ n: 1 }));
    expect(last()).toMatchObject({ state: "ready", at: sent });
  });

  test("being shown again or back online while a read is open casts no doubt", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(open()).toHaveLength(1);
    tab.changed?.();
    expect([isCurrent(), reads()]).toEqual([true, 2]);
  });

  test("a read still unanswered at the next tick casts doubt, and no second read is started", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(2);
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(last()).toMatchObject({
      state: "ready",
      current: false,
      unconfirmed: { code: "UNANSWERED" },
    });
    expect(reads()).toBe(2);
    expect(open()).toHaveLength(1);
  });
});

describe("currency is bounded by both clocks (F2)", () => {
  test("a wall clock stepped back does not keep an old answer current", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(isCurrent()).toBe(false);
  });

  test("a wall clock stepped forward ends currency even while the monotonic age is small", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(isCurrent()).toBe(false);
  });
});

describe("both clocks are re-checked with no tick or event", () => {
  test("the monotonic clock ends currency at 30 s though the wall clock was set back", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    tab.visible = false; // no reads, so nothing else casts doubt
    await vi.advanceTimersByTimeAsync(20_000);
    vi.setSystemTime(Date.now() - 20_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(isCurrent()).toBe(false);
  });

  test("a wall-clock jump ends currency within CHECK_MS (1 s), with no tick", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const reader = start();
    await answerLatest(200, OK({ n: 1 }));
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(CHECK_MS - 1);
    expect([CHECK_MS, isCurrent()]).toEqual([1_000, true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(isCurrent()).toBe(false);
    reader.dispose();
  });
});

describe("why it isn't current is the latest cause known", () => {
  test("an error after an unanswered read, then an unanswered read after the error", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(2 * LIVE_MS);
    expect(last()).toMatchObject({ unconfirmed: { code: "UNANSWERED" } });
    await answerLatest(500, FAILED);
    expect(last()).toMatchObject({ unconfirmed: { code: "INTERNAL" } });
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(3);
    expect(last()).toMatchObject({ unconfirmed: { code: "INTERNAL" } });
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(last()).toMatchObject({ unconfirmed: { code: "UNANSWERED" } });
  });
});

describe("a hung read", () => {
  test("is given up 30 s after it was sent and asked again; the page is never current meanwhile", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    const hung = open()[0] as Held;
    await vi.advanceTimersByTimeAsync(CURRENT_MS - 1);
    expect([hung.aborted, isCurrent()]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.aborted).toBe(true);
    expect(last()).toMatchObject({ current: false, unconfirmed: { code: "UNANSWERED" } });
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(3);
    await answerLatest(200, OK({ n: 2 }));
    expect(isCurrent()).toBe(true);
  });

  test("a read that is not live is never given up", async () => {
    start(false);
    await vi.advanceTimersByTimeAsync(4 * LIVE_MS);
    expect(open()).toHaveLength(1);
  });
});

describe("a live page showing an error (F3)", () => {
  test("keeps the error on screen while it asks again", async () => {
    start();
    await answerLatest(500, FAILED);
    expect(last()?.state).toBe("error");
    const before = shown.length;
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(2);
    expect(shown.slice(before).map((l) => l.state)).not.toContain("loading");
    await answerLatest(500, FAILED);
    expect(shown.slice(before).map((l) => l.state)).not.toContain("loading");
    await answerLatest(200, OK({ n: 2 })).catch(() => undefined);
  });

  test("stops asking after a refusal", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    await answerLatest(404, GONE);
    expect(last()).toMatchObject({ state: "error", error: { code: "NOT_FOUND" } });
    await vi.advanceTimersByTimeAsync(4 * LIVE_MS);
    tab.changed?.();
    expect(reads()).toBe(2);
  });
});

describe("a slow server (F4)", () => {
  test("an answer that takes longer than a tick still lands: a tick never aborts a read", async () => {
    start();
    const first = held[0] as Held;
    await vi.advanceTimersByTimeAsync(16_000);
    expect([first.aborted, reads()]).toEqual([false, 1]);
    first.answer(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ state: "ready", data: { n: 1 } });
  });
});

describe("what a live read never does", () => {
  test("reads nothing while the tab is hidden, and asks at once when shown again", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    tab.visible = false;
    tab.changed?.();
    await vi.advanceTimersByTimeAsync(3 * LIVE_MS);
    expect(reads()).toBe(1);
    expect(isCurrent()).toBe(false);
    tab.visible = true;
    tab.changed?.();
    expect(reads()).toBe(2);
    expect(isCurrent()).toBe(false);
    await answerLatest(200, OK({ n: 2 }));
    expect(isCurrent()).toBe(true);
  });

  test("offline: doubt at once, no reads, and one as soon as it is back", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    tab.online = false;
    tab.changed?.();
    expect(last()).toMatchObject({
      state: "ready",
      current: false,
      unconfirmed: { code: "OFFLINE" },
    });
    await vi.advanceTimersByTimeAsync(2 * LIVE_MS);
    expect(reads()).toBe(1);
    tab.online = true;
    tab.changed?.();
    expect(reads()).toBe(2);
    expect(last()).toMatchObject({ current: false, unconfirmed: { code: "UNANSWERED" } });
    await answerLatest(200, OK({ n: 2 }));
    expect(isCurrent()).toBe(true);
  });

  test("a failed refresh keeps the answer, unconfirmed, and the next tick asks again", async () => {
    start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    await answerLatest(500, FAILED);
    expect(last()).toMatchObject({
      state: "ready",
      data: { n: 1 },
      current: false,
      unconfirmed: { code: "INTERNAL" },
    });
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(3);
    await answerLatest(200, OK({ n: 2 }));
    expect(last()).toMatchObject({ state: "ready", data: { n: 2 }, current: true });
  });

  test("a successful reload after a refusal shows the answer and asks again", async () => {
    const reader = start();
    await answerLatest(404, GONE);
    reader.reload();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reads()).toBe(3);
  });

  test("a refusal replaces the answer: the person may no longer see it", async () => {
    for (const code of ["NOT_FOUND", "FORBIDDEN"]) {
      start();
      await answerLatest(200, OK({ n: 1 }));
      await vi.advanceTimersByTimeAsync(LIVE_MS);
      await answerLatest(code === "NOT_FOUND" ? 404 : 403, { ok: false, error: { code } });
      expect(last()).toMatchObject({ state: "error", error: { code } });
    }
  });

  test("once disposed: open reads aborted, late answers ignored, no more ticks or watching", async () => {
    const reader = start();
    const first = held[0] as Held;
    reader.dispose();
    expect(first.aborted).toBe(true);
    const before = shown.length;
    first.answer(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(4 * LIVE_MS);
    expect(shown.length).toBe(before);
    expect(reads()).toBe(1);
    expect(tab.changed).toBeNull();
  });

  test("once disposed, a current answer's expiry shows nothing", async () => {
    const reader = start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    reader.dispose();
    const before = shown.length;
    await vi.advanceTimersByTimeAsync(2 * LIVE_MS);
    expect(shown.length).toBe(before);
  });

  test("once disposed, a reload reads nothing", async () => {
    const reader = start();
    reader.dispose();
    reader.reload();
    expect(reads()).toBe(1);
  });

  test("an answer already on its way when disposed is ignored", async () => {
    const reader = start();
    (held[0] as Held).answer(200, OK({ n: 1 }));
    reader.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([]);
  });

  test("an error after disposal is ignored too", async () => {
    const reader = start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    const second = open()[0] as Held;
    reader.dispose();
    const before = shown.length;
    second.answer(500, FAILED);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown.length).toBe(before);
  });

  test("a read that is not live asks once, watches nothing and never marks itself current", async () => {
    start(false);
    await answerLatest(200, OK({ n: 1 }));
    expect(last()).toMatchObject({ state: "ready", current: false });
    await vi.advanceTimersByTimeAsync(4 * LIVE_MS);
    expect(reads()).toBe(1);
    expect(tab.changed).toBeNull();
  });

  test("a read that is not live shows its error as before, even with an answer on screen", async () => {
    const reader = start(false);
    await answerLatest(200, OK({ n: 1 }));
    reader.reload();
    await answerLatest(500, FAILED);
    expect(last()).toMatchObject({ state: "error", error: { code: "INTERNAL" } });
  });
});

describe("reloads", () => {
  test("a reload keeps the last answer on screen until the new one lands", async () => {
    const reader = start();
    await answerLatest(200, OK({ n: 1 }));
    reader.reload();
    expect(last()).toMatchObject({ state: "ready", data: { n: 1 } });
    await answerLatest(200, OK({ n: 2 }));
    expect(last()).toMatchObject({ state: "ready", data: { n: 2 } });
  });

  test("an older answer that lands after a newer read started is dropped", async () => {
    const reader = start();
    await answerLatest(200, OK({ n: 1 }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    const older = open()[0] as Held;
    reader.reload();
    await answerLatest(200, OK({ n: 3 }));
    older.answer(200, OK({ n: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ state: "ready", data: { n: 3 } });
  });

  test("a page that is not live shows loading again when retrying after an error", async () => {
    const reader = start(false);
    await answerLatest(500, FAILED);
    reader.reload();
    expect(last()).toEqual({ state: "loading" });
  });
});
