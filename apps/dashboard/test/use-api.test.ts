import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CURRENT_MS, fresh, useApi } from "../src/useApi.js";
import { mount } from "./mount.js";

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

const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => url);

describe("useApi", () => {
  let load: ReturnType<typeof useApi<{ n: number }>>;
  function Reader({ path, live = false }: { path: string | null; live?: boolean }) {
    load = useApi<{ n: number }>(path, { live });
    return null;
  }
  let answers: ((n: number) => void)[] = [];

  beforeEach(() => {
    answers = [];
    const events = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal("document", { ...events, visibilityState: "visible" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) =>
            answers.push((n) =>
              resolve(new Response(JSON.stringify({ ok: true, data: { n } }), { status: 200 })),
            ),
          ),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  test("a null path reads nothing", async () => {
    const view = await mount(createElement(Reader, { path: null }));
    expect([asked(), load.state]).toEqual([[], "loading"]);
    await view.unmount();
  });

  test("reload asks again", async () => {
    const view = await mount(createElement(Reader, { path: "/a" }));
    load.reload();
    expect(asked()).toEqual(["/pilot/v1/a", "/pilot/v1/a"]);
    await view.unmount();
  });

  test("a new path shows loading at once, never the previous path's answer", async () => {
    const view = await mount(createElement(Reader, { path: "/p/one" }));
    await act(async () => {
      answers[0]?.(1);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(load).toMatchObject({ state: "ready", data: { n: 1 } });
    await view.render(createElement(Reader, { path: "/p/two" }));
    expect(load.state).toBe("loading");
    await view.unmount();
  });

  test("turning live on starts a live read of the same path", async () => {
    const view = await mount(createElement(Reader, { path: "/a" }));
    await view.render(createElement(Reader, { path: "/a", live: true }));
    expect(asked()).toHaveLength(2);
    await view.unmount();
  });
});
