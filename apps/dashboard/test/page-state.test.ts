import { createElement, useState, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Members } from "../src/pages/Members.js";
import { CommandPalette } from "../src/shell/CommandPalette.js";
import { useAction, useApi } from "../src/useApi.js";

// A page's own state is set per test through useState; the rest of React is real.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock("../src/useApi.js", async (original) => {
  const real = await original<typeof import("../src/useApi.js")>();
  return { ...real, useApi: vi.fn(), useAction: vi.fn(real.useAction) };
});
const refresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", name: "Pilot", role: "engineer", isApprover: false }),
  useSession: () => ({ refresh }),
  useMe: () => ({ companies: [] }),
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

describe("the command palette's record search", () => {
  const hit = { type: "record", id: "t.a", title: "Email change", collection: "tasks" };
  const render = (hitsFor: string) => {
    vi.mocked(useState)
      .mockReturnValueOnce(["em", () => undefined])
      .mockReturnValueOnce([0, () => undefined])
      .mockReturnValueOnce([{ key: hitsFor, hits: [hit] }, () => undefined]);
    return renderToStaticMarkup(createElement(CommandPalette, { projectId: "p" }));
  };

  test("shows hits only for the query and project they were found for", () => {
    expect(render("p\nem")).toContain("Email change");
    expect(render("p\ne")).not.toContain("Email change");
    expect(render("q\nem")).not.toContain("Email change");
  });

  test("runs through useAction, so only the newest search's reply lands", () => {
    vi.mocked(useAction).mockClear();
    render("p\nem");
    expect(useAction).toHaveBeenCalled();
  });
});
