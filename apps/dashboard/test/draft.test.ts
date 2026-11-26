import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { Draft } from "../src/pages/Draft.js";
import { useAction, useApi } from "../src/useApi.js";

vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
  useAction: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", name: "Pilot", role: "pm", isApprover: true }),
}));

const ana = { id: "u1", name: "Ana" };
const node = (id: string) => ({
  id,
  kind: "task",
  title: `Task ${id}`,
  description: "",
  sourceRefs: [],
  paths: [],
  tags: [],
  priority: "should",
  verification: "manual",
  details: { contractText: "", checkProfileId: "", acceptanceText: "" },
});
const view = {
  draft: {
    id: "d",
    title: "Draft one",
    state: "open",
    baseRevision: 3,
    author: ana,
    proposalId: null,
    updatedAt: "2026-11-20",
  },
  graph: {
    baseRevision: 3,
    sources: [],
    nodes: [node("t.a"), node("t.b")],
    edges: [],
    retiredIds: [],
  },
  diff: { addedIds: [], changedIds: [], retiredIds: [] },
  diagnostics: [],
  approvable: false,
  stale: false,
  canEdit: true,
};

const retireButtons = (busy: boolean) => {
  vi.mocked(useApi).mockReturnValue({
    state: "ready",
    data: view,
    at: 0,
    current: false,
    reload: () => undefined,
  } as never);
  vi.mocked(useAction).mockReturnValue({
    run: async () => undefined,
    busy,
    error: null,
    clear: () => undefined,
  } as never);
  const html = renderToStaticMarkup(createElement(Draft, { projectId: "p", draftId: "d" }));
  return html.match(/<button[^>]*aria-label="Retire [^"]*"[^>]*>/g) ?? [];
};

describe("one retire at a time on a draft", () => {
  test("while a retire runs, every Retire button is disabled", () => {
    const buttons = retireButtons(true);
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toContain("disabled");
  });

  test("otherwise they can be pressed", () => {
    for (const b of retireButtons(false)) expect(b).not.toContain("disabled");
  });
});
