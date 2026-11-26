import { act, createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DocumentEditor, Draft, RecordEditor, newest } from "../src/pages/Draft.js";
import type { DraftView } from "../src/types.js";
import { useApi } from "../src/useApi.js";
import { elements, find, mount } from "./mount.js";

/**
 * A draft save carries the version its editor started from (server DRAFT_CHANGED). A refused save
 * keeps what the person typed and offers the current version; a save that lands moves the page to
 * the version it returned, and a reply that lands late never puts an older draft back.
 */

const seen = vi.hoisted(() => ({
  form: null as ReactElement<{ onSubmit: (e: unknown) => Promise<void> }> | null,
}));
// The dialog renders nothing here; its form is kept so the test can read and submit it.
vi.mock("../src/ui/Dialog.js", () => ({
  Dialog: ({ children }: { children: ReactElement<{ onSubmit: () => Promise<void> }> }) => {
    seen.form = children;
    return null;
  },
}));
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", name: "Pilot", role: "pm", isApprover: true }),
}));

const PATH = "/projects/p/drafts/d";
const task = (id: string, title = `Task ${id}`) => ({
  id,
  kind: "task",
  title,
  description: "Do it",
  sourceRefs: [],
  paths: [],
  tags: [],
  priority: "should" as const,
  verification: "manual" as const,
  details: { contractText: "", checkProfileId: "", acceptanceText: "" },
});
const draftAt = (version: number): DraftView => ({
  draft: {
    id: "d",
    title: "Draft one",
    state: "open",
    baseRevision: 3,
    author: { id: "u1", name: "Ana" },
    proposalId: null,
    version,
    updatedAt: "2026-11-20",
  },
  graph: {
    baseRevision: 3,
    sources: [{ id: "src-a", path: "docs/a.md", sha256: "a".repeat(64) }],
    nodes: [task("t.a", `Task t.a at version ${String(version)}`)],
    edges: [],
    retiredIds: [],
  },
  diff: { addedIds: [], changedIds: [], retiredIds: [] },
  diagnostics: [],
  approvable: true,
  stale: false,
  canEdit: true,
});
/** A refusal that is not about the version: the draft was submitted elsewhere. */
const SUBMITTED = {
  ok: false,
  error: { code: "CONFLICT", message: "this draft was already submitted" },
};
const CHANGED = {
  ok: false,
  error: {
    code: "CONFLICT",
    message: "the draft changed since version 4; it is version 6 now",
    details: ["DRAFT_CHANGED", "current version 6"],
  },
};

/** Every request the page sends, answered in turn from `replies`. */
let sent: { method: string; url: string; body: Record<string, unknown> | undefined }[] = [];
let replies: [number, unknown][] = [];
beforeEach(() => {
  sent = [];
  replies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({
        method: init.method ?? "GET",
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const [status, body] = replies.shift() ?? [500, {}];
      return new Response(JSON.stringify(body), { status });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const words = (node: unknown): string =>
  elements(node)
    .flatMap((p) => [p.children].flat())
    .filter((c) => typeof c === "string")
    .join("");
const button = (node: unknown, label: string) =>
  elements(node).find(
    (p) => typeof p.onClick === "function" && words({ props: p }).includes(label),
  ) as { onClick: () => void } | undefined;
const field = (id: string) =>
  find(seen.form, (p) => p.id === id) as {
    value: string;
    onChange: (e: unknown) => void;
  };
const submit = () =>
  act(async () => seen.form?.props.onSubmit({ preventDefault: () => undefined }));

describe("the newer answer wins", () => {
  test("a newer version replaces the held draft; an older or equal one does not", () => {
    expect(newest(null, draftAt(2)).draft.version).toBe(2);
    expect(newest(draftAt(2), draftAt(3)).draft.version).toBe(3);
    const held = draftAt(4);
    expect(newest(held, draftAt(3))).toBe(held);
    expect(newest(draftAt(4), held)).toBe(held);
  });
});

describe("a record editor saves from the version it opened on", () => {
  const props = (version: number, reread = vi.fn(async () => draftAt(6))) => ({
    path: PATH,
    editing: { node: task("t.a"), edges: [], isNew: false },
    nodes: [],
    sources: [],
    canRequirements: true,
    version,
    reread,
    onClose: () => undefined,
    onSaved: vi.fn(),
  });

  test("refused as changed elsewhere, it keeps the typed text, says why and offers the current version", async () => {
    const first = props(4);
    const view = await mount(createElement(RecordEditor, first));
    await act(async () => field("rec-title").onChange({ target: { value: "Typed by me" } }));
    // Another dialog saved meanwhile: this one still saves from the version it opened on.
    await view.render(createElement(RecordEditor, { ...first, version: 5 }));
    replies.push([409, CHANGED]);
    await submit();
    expect(sent[0]).toMatchObject({ method: "PUT", url: `/pilot/v1${PATH}/records/t.a` });
    expect(sent[0]?.body).toMatchObject({ version: 4, node: { title: "Typed by me" } });
    expect(first.onSaved).not.toHaveBeenCalled();
    expect(field("rec-title").value).toBe("Typed by me");
    expect(words(seen.form)).toContain("This draft was changed elsewhere after you opened it");
    expect(words(seen.form)).toContain("Your edits are still here.");

    await act(async () => button(seen.form, "Load the current version")?.onClick());
    expect(first.reread).toHaveBeenCalledOnce();
    expect(field("rec-title").value).toBe("Typed by me");
    expect(words(seen.form)).toContain("The current version is on the page now.");
    expect(button(seen.form, "Load the current version")).toBeUndefined();

    // Saving again starts from the version it loaded, and the page gets what was saved.
    replies.push([200, { ok: true, data: draftAt(7) }]);
    await submit();
    expect(sent[1]?.body).toMatchObject({ version: 6, node: { title: "Typed by me" } });
    expect(first.onSaved).toHaveBeenCalledWith(draftAt(7));
    await view.unmount();
  });

  test("refused for another reason (submitted elsewhere), it keeps the text, shows the reason and re-reads the page", async () => {
    const first = props(4);
    const view = await mount(createElement(RecordEditor, first));
    await act(async () => field("rec-title").onChange({ target: { value: "Typed by me" } }));
    replies.push([409, SUBMITTED]);
    await submit();
    expect(field("rec-title").value).toBe("Typed by me");
    expect(words(seen.form)).not.toContain("Your edits are still here.");
    expect(button(seen.form, "Load the current version")).toBeUndefined();
    const shown = elements(seen.form).find((p) => p.error !== undefined && p.error !== null);
    expect(shown?.error).toMatchObject({
      code: "CONFLICT",
      message: "this draft was already submitted",
    });
    expect(first.reread).toHaveBeenCalledOnce();
    expect(first.onSaved).not.toHaveBeenCalled();
    await view.unmount();
  });

  test("a document editor sends its version and keeps the pasted text when refused", async () => {
    const onSaved = vi.fn();
    const view = await mount(
      createElement(DocumentEditor, {
        path: PATH,
        doc: { sourceId: "src-a", path: "docs/a.md", isNew: false },
        version: 9,
        reread: async () => draftAt(10),
        onClose: () => undefined,
        onSaved,
      }),
    );
    await act(async () => field("doc-text").onChange({ target: { value: "[NOTE]\nMine\n" } }));
    replies.push([409, CHANGED]);
    await submit();
    expect(sent[0]?.body).toEqual({
      sourceId: "src-a",
      path: "docs/a.md",
      content: "[NOTE]\nMine\n",
      version: 9,
    });
    expect(field("doc-text").value).toBe("[NOTE]\nMine\n");
    expect(words(seen.form)).toContain("Your edits are still here.");
    expect(onSaved).not.toHaveBeenCalled();
    await view.unmount();
  });
});

describe("the draft page holds the newest version it was given", () => {
  const reload = vi.fn();
  let tree: unknown;
  // The page's own element tree, with its hooks in real React; nothing is inserted anywhere.
  function Page() {
    tree = Draft({ projectId: "p", draftId: "d" });
    return null;
  }
  const editor = () =>
    elements(tree).find((p) => "editing" in p && "reread" in p) as
      { version: number; onSaved: (v: DraftView) => void } | undefined;
  const docEditor = () =>
    elements(tree).find((p) => "doc" in p && "reread" in p) as
      { version: number; onSaved: (v: DraftView) => void; onClose: () => void } | undefined;
  const ready = (version: number) =>
    vi.mocked(useApi).mockReturnValue({
      state: "ready",
      data: draftAt(version),
      at: 0,
      current: true,
      reload,
    } as never);
  const press = (label: string) => act(async () => button(tree, label)?.onClick());
  const retire = (title: string) =>
    elements(tree).find((p) => p["aria-label"] === `Retire ${title}`) as { onClick: () => void };

  beforeEach(() => {
    reload.mockClear();
    ready(3);
  });

  test("an editor opens on the page's version, and a save moves the page to the version it returned", async () => {
    const view = await mount(createElement(Page));
    await press("Add record");
    expect(editor()?.version).toBe(3);
    const firstSaved = editor()?.onSaved;
    await act(async () => firstSaved?.(draftAt(4)));
    expect(editor()).toBeUndefined();
    expect(words(tree)).toContain("Task t.a at version 4");

    await press("Add record");
    expect(editor()?.version).toBe(4);
    // A late reply from the first dialog: it neither puts version 3 back nor closes this dialog.
    await act(async () => firstSaved?.(draftAt(3)));
    expect(editor()?.version).toBe(4);
    expect(words(tree)).toContain("Task t.a at version 4");
    await view.unmount();
  });

  test("a read newer than the last save's reply is what the page shows", async () => {
    const view = await mount(createElement(Page));
    await press("Add record");
    await act(async () => editor()?.onSaved(draftAt(4)));
    expect(words(tree)).toContain("Task t.a at version 4");
    ready(6);
    await view.render(createElement(Page));
    expect(words(tree)).toContain("Task t.a at version 6");
    await view.unmount();
  });

  test("loading the current version from an editor puts it on the page", async () => {
    const view = await mount(createElement(Page));
    await press("Add record");
    replies.push([200, { ok: true, data: draftAt(7) }]);
    const reread = (
      elements(tree).find((p) => "reread" in p) as { reread: () => Promise<DraftView> }
    ).reread;
    await act(async () => {
      await reread();
    });
    expect(sent[0]).toMatchObject({ method: "GET", url: `/pilot/v1${PATH}` });
    expect(words(tree)).toContain("Task t.a at version 7");
    expect(editor()?.version).toBe(7);
    await view.unmount();
  });

  test("a late save from a document editor does not close the one opened after it", async () => {
    const view = await mount(createElement(Page));
    await press("Add document");
    const firstSaved = docEditor()?.onSaved;
    await act(async () => docEditor()?.onClose());
    expect(docEditor()).toBeUndefined();
    await press("Add document");
    await act(async () => firstSaved?.(draftAt(4)));
    expect(docEditor()).toBeDefined();
    expect(words(tree)).toContain("Task t.a at version 4");
    await view.unmount();
  });

  test("a retire refused for another reason (submitted elsewhere) also re-reads the page", async () => {
    const view = await mount(createElement(Page));
    window.confirm = () => true;
    replies.push([409, SUBMITTED]);
    await act(async () => retire("Task t.a at version 3").onClick());
    expect(reload).toHaveBeenCalledOnce();
    expect(words(tree)).toContain("this draft was already submitted");
    await view.unmount();
  });

  test("retire and submit send the version on screen; refused as stale, the page reads again", async () => {
    const view = await mount(createElement(Page));
    window.confirm = () => true;
    replies.push([200, { ok: true, data: draftAt(4) }]);
    await act(async () => retire("Task t.a at version 3").onClick());
    expect(sent[0]).toMatchObject({ method: "DELETE", body: { version: 3 } });
    expect(words(tree)).toContain("Task t.a at version 4");

    replies.push([409, CHANGED]);
    await act(async () => retire("Task t.a at version 4").onClick());
    expect(sent[1]).toMatchObject({ method: "DELETE", body: { version: 4 } });
    expect(reload).toHaveBeenCalledOnce();
    expect(words(tree)).toContain("This draft was changed elsewhere after you opened it");

    replies.push([409, CHANGED]);
    await press("Submit for review");
    expect(sent[2]).toMatchObject({ method: "POST", url: `/pilot/v1${PATH}/submit` });
    expect(sent[2]?.body).toEqual({ version: 4 });
    expect(reload).toHaveBeenCalledTimes(2);
    await view.unmount();
  });
});
