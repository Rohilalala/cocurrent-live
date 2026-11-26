import { createElement, useState, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../src/api.js";
import { Review, staleDecision } from "../src/pages/Review.js";
import { useApi } from "../src/useApi.js";

// The page's own state is set per test through useState; the rest of React is real.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", name: "Pilot", role: "pm", isApprover: true }),
}));
const seen = vi.hoisted(() => ({
  actions: null as unknown,
  form: null as ReactElement<{ onSubmit: (e: unknown) => Promise<void> }> | null,
}));
vi.mock("../src/shell/Header.js", async (original) => ({
  ...(await original<typeof import("../src/shell/Header.js")>()),
  PageHead: ({ actions }: { actions: unknown }) => {
    seen.actions = actions;
    return null;
  },
}));
vi.mock("../src/ui/Dialog.js", () => ({
  Dialog: ({ children }: { children: ReactElement<{ onSubmit: () => Promise<void> }> }) => {
    seen.form = children;
    return null;
  },
}));

const refused = (reason: string) => new ApiError("CONFLICT", "", 409, [reason]);

/** The element in a rendered tree whose text is `label`. */
const find = (node: unknown, label: string): { props: { onClick: () => void } } | undefined => {
  if (Array.isArray(node)) return node.map((n) => find(n, label)).find(Boolean);
  if (typeof node !== "object" || node === null || !("props" in node)) return undefined;
  const { children } = (node as { props: { children?: unknown } }).props;
  return [children].flat().some((c) => typeof c === "string" && c.trim() === label)
    ? (node as never)
    : find(children, label);
};

describe("a decision refused because the review moved on re-reads the page", () => {
  test("revision conflict, digest mismatch and already decided are stale", () => {
    for (const reason of ["REVISION_CONFLICT", "DIGEST_MISMATCH", "PROPOSAL_NOT_PENDING"]) {
      expect([reason, staleDecision(refused(reason))]).toEqual([reason, true]);
    }
  });

  test("a wrong password, a blocked proposal or a network failure are not", () => {
    expect(staleDecision(new ApiError("FORBIDDEN", "password is incorrect", 403))).toBe(false);
    expect(staleDecision(refused("NOT_APPROVABLE"))).toBe(false);
    expect(staleDecision(new ApiError("NETWORK", "", 0))).toBe(false);
  });
});

describe("the Review page around a stale decision", () => {
  const reload = vi.fn();
  const setDeciding = vi.fn();
  const setOutdated = vi.fn();
  const review = {
    proposal: {
      id: "pr",
      title: "Email",
      state: "pending",
      baseRevision: 3,
      stale: false,
      submittedBy: null,
      submittedVia: "user",
      submittedAt: "2026-11-20",
      approvedRevision: null,
      rejection: null,
      currentRevision: 3,
      approvable: true,
      proposalDigest: "d".repeat(64),
    },
    diff: { addedIds: [], changedIds: [], retiredIds: [], affectedTaskIds: [] },
    changes: [],
    sessions: [],
    diagnostics: [],
    approver: { id: "u1", name: "Ana" },
    canDecide: true,
  };
  /** Renders the page with `deciding` and `outdated` already set. */
  function render(deciding: string | null, outdated: ApiError | null): string {
    vi.mocked(useApi).mockReturnValue({ state: "ready", data: review, reload } as never);
    vi.mocked(useState)
      .mockReturnValueOnce([deciding, setDeciding])
      .mockReturnValueOnce([outdated, setOutdated]);
    return renderToStaticMarkup(createElement(Review, { projectId: "p", proposalId: "pr" }));
  }
  afterEach(() => vi.unstubAllGlobals());

  test("the refusal closes the dialog, says why and re-reads the review", async () => {
    vi.stubGlobal("window", { location: { pathname: "/p/p/review/pr" } });
    const body = {
      ok: false,
      error: { code: "CONFLICT", message: "x", details: ["REVISION_CONFLICT"] },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status: 409 })),
    );
    render("approve", null);
    await seen.form?.props.onSubmit({ preventDefault: () => undefined });
    expect(setDeciding).toHaveBeenCalledWith(null);
    expect(setOutdated).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "REVISION_CONFLICT" }),
    );
    expect(reload).toHaveBeenCalled();
  });

  test("the out-of-date banner shows why, and starting a decision again takes it away", () => {
    const html = render(null, refused("REVISION_CONFLICT"));
    expect(html).toContain("A newer revision was approved. Review again.");
    find(seen.actions, "Approve")?.props.onClick();
    expect(setOutdated).toHaveBeenCalledWith(null);
    expect(setDeciding).toHaveBeenCalledWith("approve");
  });
});
