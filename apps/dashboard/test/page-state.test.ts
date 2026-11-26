import { act, createElement, useState, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { newSession } from "../src/api.js";
import { Members } from "../src/pages/Members.js";
import { MySettings } from "../src/pages/MySettings.js";
import { useRecordSearch } from "../src/shell/CommandPalette.js";
import { applyTheme } from "../src/theme.js";
import type { SearchHit } from "../src/types.js";
import { useApi } from "../src/useApi.js";
import { find, mount } from "./mount.js";

// A page's own state is set per test through useState; the rest of React is real.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
const refresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", name: "Pilot", role: "engineer", isApprover: false }),
  useSession: () => ({ refresh }),
  useMe: () => ({ user: { id: "u1", username: "ana", displayName: "Ana" }, companies: [] }),
}));
vi.mock("../src/theme.js", async (original) => ({
  ...(await original<typeof import("../src/theme.js")>()),
  applyTheme: vi.fn(),
}));
const seen = vi.hoisted(() => ({
  form: null as ReactElement<{ onSubmit: (e: unknown) => Promise<void> }> | null,
}));
vi.mock("../src/ui/Dialog.js", () => ({
  Dialog: ({ children }: { children: ReactElement<{ onSubmit: () => Promise<void> }> }) => {
    seen.form = children;
    return null;
  },
}));

afterEach(() => vi.unstubAllGlobals());

describe("Members", () => {
  test("a saved member change re-reads who is signed in: it may be the caller's own role", async () => {
    const member = {
      memberId: "m1",
      userId: "u1",
      username: "ana",
      displayName: "Ana",
      authority: "engineer",
      taskRole: "api ",
    };
    vi.mocked(useApi).mockReturnValue({ state: "loading", reload: () => undefined });
    vi.mocked(useState)
      .mockReturnValueOnce([false, () => undefined])
      .mockReturnValueOnce([member, () => undefined]);
    vi.stubGlobal("window", { location: { pathname: "/p/p/members" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })),
    );
    const company = { id: "c", name: "Acme", role: "member", projects: [] };
    renderToStaticMarkup(createElement(Members, { projectId: "p", company: company as never }));
    // The task role differs once trimmed, so Save sends it.
    await seen.form?.props.onSubmit({ preventDefault: () => undefined });
    expect(refresh).toHaveBeenCalled();
  });
});

describe("MySettings", () => {
  test("a theme saved under a sign-in that has since changed paints nothing", async () => {
    const view = { effective: { theme: "light" }, revision: 3 };
    vi.mocked(useApi).mockReturnValue({
      state: "ready",
      data: view,
      reload: () => undefined,
    } as never);
    vi.stubGlobal("window", { location: { pathname: "/settings" } });
    for (const signedInAgain of [false, true]) {
      vi.mocked(applyTheme).mockClear();
      let answer: (() => void) | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise((resolve) => {
              answer = () => resolve({ status: 200, json: async () => ({ ok: true, data: {} }) });
            }),
        ),
      );
      let page: unknown;
      renderToStaticMarkup(
        createElement(() => {
          page = MySettings();
          return null;
        }),
      );
      const dark = find(page, (p) => p.value === "dark") as { onChange: () => void };
      dark.onChange();
      if (signedInAgain) newSession();
      answer?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect([signedInAgain, vi.mocked(applyTheme).mock.calls]).toEqual([
        signedInAgain,
        signedInAgain ? [] : [["dark"]],
      ]);
    }
  });
});

/** A search reply with one hit titled `title`. */
const found = (title: string) => ({
  status: 200,
  json: async () => ({ ok: true, data: { hits: [{ type: "record", id: title, title }] } }),
});
/** Runs `run`, then lets the 200 ms search delay and any replies play out. */
const settle = (run: () => void) =>
  act(async () => {
    run();
    await vi.advanceTimersByTimeAsync(200);
  });

describe("the command palette's record search", () => {
  let hits: readonly SearchHit[] = [];
  function Searcher({ projectId, q }: { projectId: string; q: string }) {
    hits = useRecordSearch(projectId, q);
    return null;
  }
  const titles = () => hits.map((h) => h.title);

  test("an older search's reply arriving after a newer one's never replaces its hits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const replies: ((title: string) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => replies.push((title) => resolve(found(title))))),
    );
    const view = await mount(createElement(Searcher, { projectId: "p", q: "em" }));
    await settle(() => undefined);
    await view.render(createElement(Searcher, { projectId: "p", q: "ema" }));
    await settle(() => undefined);
    await settle(() => replies[1]?.("Email change"));
    expect(titles()).toEqual(["Email change"]);
    await settle(() => replies[0]?.("Emergency contact"));
    expect(titles()).toEqual(["Email change"]);
    await view.render(createElement(Searcher, { projectId: "q", q: "ema" }));
    expect(titles()).toEqual([]);
    await view.unmount();
    vi.useRealTimers();
  });
});
