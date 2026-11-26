import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 3 (docs/company-dashboard/SPEC.md D7): pilot knowledge and pilot proposals close to new
 * writes once a project has approved context or has imported its knowledge into a draft, which
 * happens once. The import keeps provenance: the knowledge text becomes a stored reference
 * document, and every imported record cites its own anchor in it. History stays readable.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Node = Record<string, any>;

const reason = (res: { json: Record<string, any> }) => res.json.error?.details?.[0];

const KNOWLEDGE = {
  schemaVersion: "1",
  title: "Mobile wiki",
  nodes: [
    {
      id: "req-login",
      kind: "requirement",
      title: "Sign in with email",
      body: "People sign in with their email and a one-time code.",
      roleKeys: [],
      sourceRefs: ["wiki/login"],
    },
    {
      id: "task login ui",
      kind: "task",
      title: "Build the sign-in screen",
      body: "The screen asks for an email, then the code.",
      roleKeys: ["mobile"],
      sourceRefs: [],
    },
    {
      id: "doc-style",
      kind: "document",
      title: "Style guide",
      body: "Buttons are rounded.",
      roleKeys: [],
      sourceRefs: [],
    },
  ],
  edges: [
    { id: "e1", source: "task login ui", target: "req-login", type: "implements" },
    { id: "e2", source: "doc-style", target: "req-login", type: "mentions" },
  ],
};

describe.skipIf(DATABASE_URL === "")("pilot knowledge retires into the approved lineage", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const mobile = () => `/projects/${fx.mobile}`;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    for (const [who, authority] of [
      ["pm", "pm"],
      ["engineer", "member"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, $4, 'mobile')`,
        [randomUUID(), fx.mobile, fx.ids[who], authority],
      );
    }
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("before any import or approval, knowledge and pilot proposals are still written", async () => {
    const published = await fx.send("pm", "POST", `${mobile()}/knowledge/import`, {
      expectedKnowledgeRevision: 0,
      document: KNOWLEDGE,
    });
    expect(published.status, JSON.stringify(published.json)).toBe(201);
    const proposal = await fx.send("engineer", "POST", `${mobile()}/proposals`, {
      title: "Add a remember-me box",
      requestedChange: "Keep people signed in for 30 days.",
      rationale: "Fewer codes to type.",
    });
    expect(proposal.status, JSON.stringify(proposal.json)).toBe(201);
    // The drafts list says the knowledge can still be moved into a draft.
    expect((await fx.get("pm", `${mobile()}/drafts`)).json.data.knowledge).toEqual({
      revision: 1,
      imported: false,
    });
  });

  test("only someone who may edit requirements imports, and the import keeps provenance", async () => {
    expect(
      (await fx.send("engineer", "POST", `${mobile()}/drafts/from-knowledge`, {})).status,
    ).toBe(403);
    const res = await fx.send("pm", "POST", `${mobile()}/drafts/from-knowledge`, {});
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const data = res.json.data;
    expect(data.draft.title).toBe("Imported from pilot knowledge revision 1");
    expect(data.dropped).toEqual({ edges: ["e2 (mentions)"] });

    const nodes = data.graph.nodes as Node[];
    const byTitle = (t: string) => nodes.find((n) => n.title === t) as Node;
    expect(byTitle("Sign in with email")).toMatchObject({ id: "req-login", kind: "requirement" });
    const task = byTitle("Build the sign-in screen");
    expect(task.id).toMatch(/^[a-zA-Z][a-zA-Z0-9._-]*$/);
    expect(task).toMatchObject({ kind: "task", tags: expect.arrayContaining(["role:mobile"]) });
    expect(byTitle("Style guide")).toMatchObject({ kind: "decision" });

    const source = (data.graph.sources as Node[]).find((s) => s.id === "src-knowledge");
    expect(source?.path).toBe("pilot-knowledge/revision-1.md");
    const stored = await pool.query<{ content: string }>(
      "SELECT content FROM collab_spec_documents WHERE pilot_project_id = $1 AND sha256 = $2",
      [fx.mobile, source?.sha256],
    );
    expect(stored.rows[0]?.content).toContain("People sign in with their email");
    for (const n of nodes)
      expect(n.sourceRefs).toEqual([expect.stringMatching(/^src-knowledge#K-\d+$/)]);
    expect(data.graph.edges).toEqual([
      expect.objectContaining({ from: task.id, type: "implements", to: "req-login" }),
    ]);
    const codes = (data.diagnostics as { code: string }[]).map((d) => d.code);
    expect(codes).not.toContain("SOURCE_REF");
    expect(codes).not.toContain("SOURCE_ANCHOR");
  });

  test("after the import, knowledge and pilot proposals refuse new writes, once and for all; history stays readable", async () => {
    const knowledge = await fx.send("pm", "POST", `${mobile()}/knowledge/import`, {
      expectedKnowledgeRevision: 1,
      document: KNOWLEDGE,
    });
    expect(knowledge.status).toBe(409);
    expect(reason(knowledge)).toBe("KNOWLEDGE_RETIRED");
    const proposal = await fx.send("engineer", "POST", `${mobile()}/proposals`, {
      title: "Too late",
      requestedChange: "x",
      rationale: "y",
    });
    expect(proposal.status).toBe(409);
    expect(reason(proposal)).toBe("KNOWLEDGE_RETIRED");
    const again = await fx.send("pm", "POST", `${mobile()}/drafts/from-knowledge`, {});
    expect(again.status).toBe(409);
    expect(reason(again)).toBe("KNOWLEDGE_RETIRED");
    expect((await fx.get("engineer", `${mobile()}/knowledge`)).status).toBe(200);
    expect((await fx.get("pm", `${mobile()}/drafts`)).json.data.knowledge).toEqual({
      revision: 1,
      imported: true,
    });
    expect((await fx.get("pm", `/projects/${fx.billing}/drafts`)).json.data.knowledge).toBeNull();
    expect((await fx.get("engineer", `${mobile()}/proposals`)).status).toBe(200);
  });

  test("a project with approved context takes no new knowledge even without an import", async () => {
    const res = await fx.send("pm", "POST", `/projects/${fx.billing}/knowledge/import`, {
      expectedKnowledgeRevision: 0,
      document: KNOWLEDGE,
    });
    expect(res.status).toBe(409);
    expect(reason(res)).toBe("KNOWLEDGE_RETIRED");
    const nothing = await fx.send(
      "pm",
      "POST",
      `/projects/${fx.billing}/drafts/from-knowledge`,
      {},
    );
    expect(nothing.status).toBe(404);
  });
});
