import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 2 drafts (docs/company-dashboard/SPEC.md §4, §5): a draft is an editable copy of the
 * active approved revision that becomes a proposal through the real `proposeSpec`. Only its author
 * edits it; requirement records are for PMs and the approver; a viewer never drafts; a draft never
 * changes the active revision.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Node = Record<string, any>;

const drafts = (project: string) => `/projects/${project}/drafts`;

describe.skipIf(DATABASE_URL === "")("company dashboard drafts", () => {
  let pool: Pool;
  let fx: CompanyFixture;

  async function newDraft(who: "pm" | "engineer" | "approver", title = "Change email") {
    const res = await fx.send(who, "POST", drafts(fx.billing), { title });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data.draft.id as string;
  }
  async function draftGraph(who: Parameters<CompanyFixture["get"]>[0], id: string) {
    const res = await fx.get(who, `${drafts(fx.billing)}/${id}`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.data;
  }
  const nodeOf = (data: any, id: string): Node =>
    structuredClone(data.graph.nodes.find((n: Node) => n.id === id));
  const outgoing = (data: any, id: string) =>
    structuredClone(data.graph.edges.filter((e: Node) => e.from === id));

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("a draft starts as a copy of the active revision, with nothing changed", async () => {
    const id = await newDraft("engineer");
    const data = await draftGraph("engineer", id);
    expect(data.draft).toMatchObject({ id, title: "Change email", state: "open", baseRevision: 1 });
    expect(data.draft.author).toMatchObject({ id: fx.ids.engineer });
    expect(data.graph.baseRevision).toBe(1);
    expect(data.diff).toEqual({ addedIds: [], changedIds: [], retiredIds: [] });
    expect(data.canEdit).toBe(true);
    const list = await fx.get("pm", drafts(fx.billing));
    expect((list.json.data.drafts as { id: string }[]).map((d) => d.id)).toContain(id);
  });

  test("a viewer cannot draft, a non-member gets 404, and a device drafts as its owner", async () => {
    expect((await fx.send("viewer", "POST", drafts(fx.billing), { title: "x" })).status).toBe(403);
    expect((await fx.send("admin", "POST", drafts(fx.billing), { title: "x" })).status).toBe(404);
    expect((await fx.send("outsider", "POST", drafts(fx.billing), { title: "x" })).status).toBe(
      404,
    );
    const credential = await fx.device("engineer", fx.billing);
    const byDevice = await fx.sendAsDevice(credential, "POST", drafts(fx.billing), {
      title: "From Codex",
    });
    expect(byDevice.status, JSON.stringify(byDevice.json)).toBe(201);
    expect(byDevice.json.data.draft.author).toMatchObject({ id: fx.ids.engineer });
  });

  test("an engineer edits technical records but not requirements; the approver and PMs edit requirements", async () => {
    const id = await newDraft("engineer");
    const data = await draftGraph("engineer", id);
    const contract = nodeOf(data, "ctr.email");
    contract.description = "PATCH /account/email, now idempotent";
    const put = await fx.send("engineer", "PUT", `${drafts(fx.billing)}/${id}/records/ctr.email`, {
      node: contract,
      edges: outgoing(data, "ctr.email"),
      version: 1,
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data.diff.changedIds).toContain("ctr.email");

    const requirement = nodeOf(data, "req.email");
    requirement.title = "Update email address";
    const refused = await fx.send(
      "engineer",
      "PUT",
      `${drafts(fx.billing)}/${id}/records/req.email`,
      {
        node: requirement,
        edges: outgoing(data, "req.email"),
        version: 2,
      },
    );
    expect(refused.status).toBe(403);
    const asRequirement = { ...contract, kind: "requirement" };
    const kindChange = await fx.send(
      "engineer",
      "PUT",
      `${drafts(fx.billing)}/${id}/records/ctr.email`,
      {
        node: asRequirement,
        edges: [],
        version: 2,
      },
    );
    expect(kindChange.status).toBe(403);

    for (const who of ["approver", "pm"] as const) {
      const own = await newDraft(who);
      const ownData = await draftGraph(who, own);
      const req = nodeOf(ownData, "req.email");
      req.title = `Update email (${who})`;
      const ok = await fx.send(who, "PUT", `${drafts(fx.billing)}/${own}/records/req.email`, {
        node: req,
        edges: outgoing(ownData, "req.email"),
        version: 1,
      });
      expect([who, ok.status]).toEqual([who, 200]);
    }
  });

  test("only the author edits a draft; other members read it", async () => {
    const id = await newDraft("pm");
    const data = await draftGraph("engineer", id);
    expect(data.canEdit).toBe(false);
    const contract = nodeOf(data, "ctr.email");
    const res = await fx.send("engineer", "PUT", `${drafts(fx.billing)}/${id}/records/ctr.email`, {
      node: contract,
      edges: outgoing(data, "ctr.email"),
      version: 1,
    });
    expect(res.status).toBe(403);
    expect(
      (
        await fx.send("engineer", "PATCH", `${drafts(fx.billing)}/${id}`, {
          title: "Mine",
          version: 1,
        })
      ).status,
    ).toBe(403);
    expect((await fx.get("viewer", `${drafts(fx.billing)}/${id}`)).status).toBe(200);
  });

  test("an edit that would break the graph's shape is refused and changes nothing", async () => {
    const id = await newDraft("engineer");
    const data = await draftGraph("engineer", id);
    const contract = nodeOf(data, "ctr.email");
    const bad = await fx.send("engineer", "PUT", `${drafts(fx.billing)}/${id}/records/ctr.email`, {
      node: { ...contract, priority: "urgent" },
      edges: [],
      version: 1,
    });
    expect(bad.status).toBe(400);
    const mismatch = await fx.send(
      "engineer",
      "PUT",
      `${drafts(fx.billing)}/${id}/records/ctr.other`,
      {
        node: contract,
        edges: [],
        version: 1,
      },
    );
    expect(mismatch.status).toBe(400);
    const after = await draftGraph("engineer", id);
    expect(after.diff).toEqual({ addedIds: [], changedIds: [], retiredIds: [] });
  });

  test("retiring a record removes it and its edges and lists its id", async () => {
    const id = await newDraft("engineer");
    const res = await fx.send("engineer", "DELETE", `${drafts(fx.billing)}/${id}/records/task.ui`, {
      version: 1,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const data = await draftGraph("engineer", id);
    expect(data.graph.nodes.some((n: Node) => n.id === "task.ui")).toBe(false);
    expect(data.graph.edges.some((e: Node) => e.from === "task.ui" || e.to === "task.ui")).toBe(
      false,
    );
    expect(data.graph.retiredIds).toContain("task.ui");
    expect(data.diff.retiredIds).toEqual(["task.ui"]);
    expect(
      (
        await fx.send("engineer", "DELETE", `${drafts(fx.billing)}/${id}/records/req.email`, {
          version: 2,
        })
      ).status,
    ).toBe(403);
  });

  test("a reference document is stored by its hash and its anchors back the records that cite it", async () => {
    const id = await newDraft("engineer");
    const content = "# Notes\n\n[NOTE-ONE]\nThe first note.\n";
    const doc = await fx.send("engineer", "PUT", `${drafts(fx.billing)}/${id}/documents`, {
      sourceId: "src-notes",
      path: "docs/notes.md",
      content,
      version: 1,
    });
    expect(doc.status, JSON.stringify(doc.json)).toBe(200);
    const data = await draftGraph("engineer", id);
    const source = (data.graph.sources as Node[]).find((s) => s.id === "src-notes");
    expect(source).toMatchObject({ path: "docs/notes.md" });
    const stored = await pool.query("SELECT content FROM collab_spec_documents WHERE sha256 = $1", [
      source?.sha256,
    ]);
    expect(stored.rows).toEqual([{ content }]);

    const decision = {
      id: "dec.notes",
      kind: "decision",
      title: "Keep notes in the repository",
      description: "Notes live beside the code.",
      sourceRefs: ["src-notes#NOTE-ONE"],
      paths: [],
      tags: [],
      priority: "should",
      verification: "not_applicable",
      details: { contractText: "", checkProfileId: "", acceptanceText: "" },
    };
    const added = await fx.send(
      "engineer",
      "PUT",
      `${drafts(fx.billing)}/${id}/records/dec.notes`,
      {
        node: decision,
        edges: [],
        version: 2,
      },
    );
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    expect(added.json.data.diff.addedIds).toEqual(["dec.notes"]);
    const anchorCodes = (added.json.data.diagnostics as { code: string }[]).map((d) => d.code);
    expect(anchorCodes).not.toContain("SOURCE_ANCHOR");
    expect(anchorCodes).not.toContain("SOURCE_REF");
  });

  test("submitting proposes the draft through the approved-spec engine and leaves the active revision alone", async () => {
    const id = await newDraft("engineer");
    const data = await draftGraph("engineer", id);
    const contract = nodeOf(data, "ctr.email");
    contract.description = "PATCH /account/email with a confirmation step";
    await fx.send("engineer", "PUT", `${drafts(fx.billing)}/${id}/records/ctr.email`, {
      node: contract,
      edges: outgoing(data, "ctr.email"),
      version: 1,
    });
    const submit = await fx.send("engineer", "POST", `${drafts(fx.billing)}/${id}/submit`, {
      version: 2,
    });
    expect(submit.status, JSON.stringify(submit.json)).toBe(200);
    expect(submit.json.data).toMatchObject({ approvable: true, baseRevision: 1 });
    expect(submit.json.data.proposalDigest).toMatch(/^[a-f0-9]{64}$/);
    const proposal = await pool.query(
      "SELECT state, submitted_by_user FROM collab_spec_proposals WHERE id = $1",
      [submit.json.data.proposalId],
    );
    expect(proposal.rows).toEqual([{ state: "pending", submitted_by_user: fx.ids.engineer }]);

    const after = await draftGraph("engineer", id);
    expect(after.draft).toMatchObject({
      state: "proposed",
      proposalId: submit.json.data.proposalId,
    });
    const overview = await fx.get("engineer", `/projects/${fx.billing}/overview`);
    expect(overview.json.data.activeRevision.revision).toBe(1);
    const again = await fx.send(
      "engineer",
      "PUT",
      `${drafts(fx.billing)}/${id}/records/ctr.email`,
      {
        node: contract,
        edges: [],
        version: 3,
      },
    );
    expect(again.status).toBe(409);
    expect(
      (await fx.send("engineer", "POST", `${drafts(fx.billing)}/${id}/submit`, { version: 3 }))
        .status,
    ).toBe(409);
  });

  test("a draft is reachable only through its own project", async () => {
    const id = await newDraft("engineer");
    expect((await fx.get("twoCo", `${drafts(fx.payroll)}/${id}`)).status).toBe(404);
  });
});
