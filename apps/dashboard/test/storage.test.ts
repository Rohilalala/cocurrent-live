import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { StorageUsed } from "../src/pages/CompanySettings.js";
import { RecordEditor } from "../src/pages/Draft.js";

vi.mock("../src/ui/Dialog.js", () => ({
  Dialog: ({ children }: { children: unknown }) => children,
}));

const GB = 1024 ** 3;
const render = (usedBytes: number) =>
  renderToStaticMarkup(createElement(StorageUsed, { usedBytes, limitBytes: 5 * GB }));

describe("company settings say how much storage is used (CC-027)", () => {
  test("used of the limit, and no warning with room to spare", () => {
    const html = render(1.2 * GB);
    expect(html).toContain("Storage: 1.2 GB of 5 GB used");
    expect(html).not.toContain("error-text");
  });

  test("a warning near the limit and another at it", () => {
    expect(render(4 * GB)).toContain("Storage is getting full");
    expect(render(5 * GB - 4096)).toContain("Storage is full or almost full");
  });
});

const editor = (description: string) =>
  renderToStaticMarkup(
    createElement(RecordEditor, {
      path: "/p",
      editing: {
        isNew: false,
        node: {
          id: "req.a",
          kind: "requirement",
          title: "A",
          description,
          sourceRefs: [],
          paths: [],
          tags: [],
          priority: "should",
          verification: "manual",
          details: { contractText: "", checkProfileId: "", acceptanceText: "" },
        },
        edges: [],
      },
      nodes: [],
      sources: [],
      canRequirements: true,
      version: 1,
      reread: async () => undefined as never,
      onClose: () => undefined,
      onSaved: () => undefined,
    }),
  );

describe("the draft editor says when a record's text is too long (CC-027)", () => {
  test("over 32 KB names the field; at the limit it says nothing", () => {
    expect(editor("x".repeat(32 * 1024 + 1))).toContain("Description is over 32 KB");
    expect(editor("x".repeat(32 * 1024))).not.toContain("over 32 KB");
  });
});
