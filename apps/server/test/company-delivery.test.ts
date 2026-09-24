import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RequirementsGraph } from "@cocurrent/context";
import { describe, expect, test } from "vitest";
import { buildContextBundle, type ContextSources } from "../src/pilot/context.js";
import { PilotError } from "../src/pilot/errors.js";

/**
 * Slice 3 delivery (docs/company-dashboard/SPEC.md §7, D7, D8): the project bundle carries the
 * active approved revision's records for the member's task role, mandatory and never cut; pilot
 * knowledge is delivered only while no revision is approved; reference documents are listed by
 * title with the tool that reads them.
 */

const DEMO = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../demo/graph.json"), "utf8"),
) as RequirementsGraph;

const KNOWLEDGE = {
  revision: 4,
  publishedAuthority: "pm" as const,
  document: {
    schemaVersion: "0.1.0" as never,
    title: "Legacy knowledge",
    nodes: [
      {
        id: "legacy.note",
        kind: "concept",
        title: "Old wiki page",
        body: "Knowledge the PM published before approvals existed.",
        roleKeys: [],
        sourceRefs: [],
      },
    ],
    edges: [],
  } as never,
};

function sources(approved: ContextSources["approved"], knowledge = KNOWLEDGE): ContextSources {
  return { projectId: "p1", contextRevision: 2, knowledge, notes: [], files: [], approved };
}

function graph(change: (g: RequirementsGraph) => void = () => undefined): RequirementsGraph {
  const g = structuredClone(DEMO);
  change(g);
  return g;
}

const member = (taskRole: string) => ({ memberId: "m1", taskRole });

describe("approved context in the project bundle", () => {
  test("delivers every untagged approved record, its relations and the reference documents", () => {
    const bundle = buildContextBundle(sources({ revision: 3, graph: graph() }), member("backend"));
    const approved = bundle.items.filter((i) => i.kind === "approved");
    expect(approved.map((i) => i.id).toSorted()).toEqual(DEMO.nodes.map((n) => n.id).toSorted());
    expect(approved.every((i) => i.sourceRef.startsWith("spec:rev:3#"))).toBe(true);
    expect(approved[0]).toMatchObject({
      authority: "approver",
      inclusionReason: { rule: "approved_project_wide" },
    });
    expect(bundle.items.filter((i) => i.kind === "relationship")).toHaveLength(DEMO.edges.length);
    const refs = bundle.items.filter((i) => i.kind === "reference");
    expect(refs).toEqual([
      expect.objectContaining({ id: "src-account", title: "demo/account-demo.md", body: "" }),
    ]);
    expect(bundle.renderedContext).toContain("## Approved context (revision 3)");
    expect(bundle.renderedContext).toContain("cocurrent_record src-account");
    expect(bundle.renderedContext.length).toBeLessThanOrEqual(8_000);
  });

  test("a record tagged for another task role stays out, and so do relations to it", () => {
    const g = graph((x) => {
      const ui = x.nodes.find((n) => n.id === "task.ui");
      if (ui !== undefined) ui.tags = [...ui.tags, "role:frontend"];
      const api = x.nodes.find((n) => n.id === "task.api");
      if (api !== undefined) api.tags = [...api.tags, "role:backend"];
    });
    const bundle = buildContextBundle(sources({ revision: 3, graph: g }), member("backend"));
    const ids = bundle.items.filter((i) => i.kind === "approved").map((i) => i.id);
    expect(ids).not.toContain("task.ui");
    expect(ids).toContain("task.api");
    expect(bundle.items.find((i) => i.id === "task.api")?.inclusionReason).toEqual({
      rule: "approved_role",
      roleKey: "backend",
    });
    const relations = bundle.items.filter((i) => i.kind === "relationship").map((i) => i.id);
    expect(relations.some((id) => id.includes("task.ui"))).toBe(false);
    const frontend = buildContextBundle(sources({ revision: 3, graph: g }), member("frontend"));
    expect(frontend.items.map((i) => i.id)).toContain("task.ui");
  });

  test("pilot knowledge is delivered only while nothing is approved", () => {
    const withApproval = buildContextBundle(
      sources({ revision: 1, graph: graph() }),
      member("backend"),
    );
    expect(withApproval.items.some((i) => i.kind === "knowledge")).toBe(false);
    expect(withApproval.renderedContext).not.toContain("Old wiki page");
    const without = buildContextBundle(sources(null), member("backend"));
    expect(without.items.map((i) => i.id)).toContain("legacy.note");
    expect(without.items.some((i) => i.kind === "approved")).toBe(false);
  });

  test("a revision too large for the budget is refused, never cut", () => {
    const big = graph((x) => {
      for (const n of x.nodes) n.description = `${n.description} ${"detail ".repeat(200)}`;
    });
    let thrown: unknown;
    try {
      buildContextBundle(sources({ revision: 9, graph: big }), member("backend"));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PilotError);
    expect(thrown).toMatchObject({ code: "CONTEXT_TOO_LARGE" });
    expect((thrown as PilotError).details.join(" ")).toMatch(/approved records/);
  });

  test("the bundle hash moves with the approved revision and nothing else changes it", () => {
    const a = buildContextBundle(sources({ revision: 3, graph: graph() }), member("backend"));
    const again = buildContextBundle(sources({ revision: 3, graph: graph() }), member("backend"));
    const b = buildContextBundle(sources({ revision: 4, graph: graph() }), member("backend"));
    expect(again.bundleHash).toBe(a.bundleHash);
    expect(b.bundleHash).not.toBe(a.bundleHash);
  });

  test("in a room, the room's approved task context carries the records, so the project bundle adds none", () => {
    const full = buildContextBundle(sources({ revision: 3, graph: graph() }), member("backend"));
    const pointer = buildContextBundle(sources({ revision: 3, graph: graph() }), {
      ...member("backend"),
      inRoom: true,
    });
    expect(
      pointer.items.filter((i) => ["approved", "reference", "knowledge"].includes(i.kind)),
    ).toEqual([]);
    expect(pointer.renderedContext).not.toContain("Approved context");
    expect(pointer.renderedContext).not.toContain("approved revision");
    expect(pointer.renderedContext).not.toContain("Old wiki page");
    expect(pointer.renderedCharacters).toBeLessThan(full.renderedCharacters);
    expect(pointer.bundleHash).not.toBe(full.bundleHash);
  });
});
