import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * A draft save carries the version the editor started from, and a stale one is refused instead of
 * overwriting a newer draft (two tabs, two dialogs, a late reply, the person's own session). Every
 * write moves the version on by one. A browser must send it; a device may leave it out, because a
 * bridge installed before versions existed cannot send one.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Json = Record<string, any>;

describe.skipIf(DATABASE_URL === "")("a draft's version", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const drafts = () => `/projects/${fx.billing}/drafts`;

  async function newDraft(): Promise<Json> {
    const res = await fx.send("engineer", "POST", drafts(), { title: "Versioned" });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data;
  }
  const read = async (id: string): Promise<Json> =>
    (await fx.get("engineer", `${drafts()}/${id}`)).json.data;
  const contract = (view: Json, description: string) => ({
    node: { ...view.graph.nodes.find((n: Json) => n.id === "ctr.email"), description },
    edges: view.graph.edges.filter((e: Json) => e.from === "ctr.email"),
  });
  const writes = (id: string, view: Json) =>
    [
      ["record", "PUT", `${drafts()}/${id}/records/ctr.email`, contract(view, "Changed once")],
      ["retire", "DELETE", `${drafts()}/${id}/records/task.ui`, {}],
      [
        "document",
        "PUT",
        `${drafts()}/${id}/documents`,
        { sourceId: "src-notes", path: "docs/notes.md", content: "[NOTE]\n" },
      ],
      ["title", "PATCH", `${drafts()}/${id}`, { title: "Renamed" }],
    ] as const;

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

  test("a new draft is version 1, and every kind of write moves it on by one", async () => {
    const view = await newDraft();
    expect(view.draft.version).toBe(1);
    let version = 1;
    for (const [what, method, url, body] of writes(view.draft.id, view)) {
      const res = await fx.send("engineer", method, url, { ...body, version });
      expect([what, res.status], JSON.stringify(res.json)).toEqual([what, 200]);
      expect([what, res.json.data.draft.version]).toEqual([what, version + 1]);
      version += 1;
      expect((await read(view.draft.id)).draft.version).toBe(version);
    }
    const submit = await fx.send("engineer", "POST", `${drafts()}/${view.draft.id}/submit`, {
      version,
    });
    expect(submit.status, JSON.stringify(submit.json)).toBe(200);
    expect((await read(view.draft.id)).draft).toMatchObject({ state: "proposed", version: 6 });
    const listed = await fx.get("engineer", drafts());
    expect((listed.json.data.drafts as Json[]).find((d) => d.id === view.draft.id)?.version).toBe(
      6,
    );
  });

  test("a write from an older version is refused with DRAFT_CHANGED and changes nothing", async () => {
    const view = await newDraft();
    const id = view.draft.id as string;
    const first = await fx.send("engineer", "PUT", `${drafts()}/${id}/records/ctr.email`, {
      ...contract(view, "The newer text"),
      version: 1,
    });
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    const current = await read(id);

    for (const [what, method, url, body] of writes(id, view)) {
      const res = await fx.send("engineer", method, url, { ...body, version: 1 });
      expect([what, res.status, res.json.error?.code, res.json.error?.details]).toEqual([
        what,
        409,
        "CONFLICT",
        ["DRAFT_CHANGED", "current version 2"],
      ]);
    }
    const submit = await fx.send("engineer", "POST", `${drafts()}/${id}/submit`, { version: 1 });
    expect([submit.status, submit.json.error?.details?.[0]]).toEqual([409, "DRAFT_CHANGED"]);

    expect(await read(id)).toEqual(current);
    const proposals = await pool.query(
      "SELECT count(*)::int AS n FROM collab_spec_drafts WHERE id = $1 AND proposal_id IS NOT NULL",
      [id],
    );
    expect(proposals.rows).toEqual([{ n: 0 }]);
    // The version the refusal named is the one to save from.
    const fresh = await fx.send("engineer", "PUT", `${drafts()}/${id}/records/ctr.email`, {
      ...contract(current, "Saved over it, knowingly"),
      version: 2,
    });
    expect(fresh.status, JSON.stringify(fresh.json)).toBe(200);
    expect(fresh.json.data.draft.version).toBe(3);
  });

  test("two writes from the same version: exactly one is saved, the other is refused", async () => {
    for (const [a, b] of [
      ["record", "record"],
      ["record", "retire"],
      ["document", "title"],
      ["retire", "title"],
    ] as const) {
      const view = await newDraft();
      const id = view.draft.id as string;
      const all = writes(id, view);
      const pick = (what: string) => all.find((w) => w[0] === what) ?? all[0];
      const [, m1, u1, b1] = pick(a);
      const [, m2, u2, b2] = pick(b);
      const second = a === b ? contract(view, "The other dialog") : b2;
      const results = await Promise.all([
        fx.send("engineer", m1, u1, { ...b1, version: 1 }),
        fx.send("engineer", m2, u2, { ...second, version: 1 }),
      ]);
      const statuses = results.map((r) => r.status).toSorted();
      expect([a, b, statuses]).toEqual([a, b, [200, 409]]);
      const refused = results.find((r) => r.status === 409);
      expect(refused?.json.error?.details?.[0]).toBe("DRAFT_CHANGED");
      expect((await read(id)).draft.version).toBe(2);
    }
  });

  test("submit and retire race: only one acts on the version both started from", async () => {
    const view = await newDraft();
    const id = view.draft.id as string;
    const results = await Promise.all([
      fx.send("engineer", "POST", `${drafts()}/${id}/submit`, { version: 1 }),
      fx.send("engineer", "DELETE", `${drafts()}/${id}/records/task.ui`, { version: 1 }),
    ]);
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
    const after = await read(id);
    // Whichever won, the proposal and the draft agree: a submitted draft never lost task.ui after.
    const retired = !after.graph.nodes.some((n: Json) => n.id === "task.ui");
    expect(after.draft.state === "proposed" ? !retired : retired).toBe(true);
  });

  test("submit and a record save race: exactly one wins, and the proposal holds what was submitted", async () => {
    for (let round = 0; round < 3; round += 1) {
      const view = await newDraft();
      const id = view.draft.id as string;
      const [submit, save] = await Promise.all([
        fx.send("engineer", "POST", `${drafts()}/${id}/submit`, { version: 1 }),
        fx.send("engineer", "PUT", `${drafts()}/${id}/records/ctr.email`, {
          ...contract(view, "Saved while submitting"),
          version: 1,
        }),
      ]);
      expect([submit.status, save.status].toSorted()).toEqual([200, 409]);
      const after = await read(id);
      const proposal = await pool.query<{ graph: Json }>(
        "SELECT p.graph FROM collab_spec_proposals p JOIN collab_spec_drafts d ON d.proposal_id = p.id WHERE d.id = $1",
        [id],
      );
      const proposed = proposal.rows[0]?.graph.nodes.find((n: Json) => n.id === "ctr.email");
      if (submit.status === 200) {
        expect(after.draft).toMatchObject({ state: "proposed", version: 2 });
        expect(proposed?.description).not.toBe("Saved while submitting");
      } else {
        expect(after.draft).toMatchObject({ state: "open", version: 2 });
        expect(proposal.rows).toEqual([]);
      }
    }
  });

  test("fifteen parallel submits of fifteen drafts all succeed (one connection each)", async () => {
    const views = [];
    for (let i = 0; i < 15; i += 1) views.push(await newDraft());
    const results = await Promise.all(
      views.map((v) =>
        fx.send("engineer", "POST", `${drafts()}/${v.draft.id as string}/submit`, { version: 1 }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(15).fill(200));
  });

  test("a stale write to a draft submitted elsewhere is told it was submitted, not that it changed", async () => {
    const view = await newDraft();
    const id = view.draft.id as string;
    expect(
      (await fx.send("engineer", "POST", `${drafts()}/${id}/submit`, { version: 1 })).status,
    ).toBe(200);
    for (const [what, method, url, body] of writes(id, view)) {
      const res = await fx.send("engineer", method, url, { ...body, version: 1 });
      expect([what, res.status, res.json.error?.message, res.json.error?.details]).toEqual([
        what,
        409,
        "this draft was already submitted",
        undefined,
      ]);
    }
  });

  test("a draft's document is read with its stored text and the draft's version", async () => {
    const view = await newDraft();
    const id = view.draft.id as string;
    const saved = await fx.send("engineer", "PUT", `${drafts()}/${id}/documents`, {
      sourceId: "src-notes",
      path: "docs/notes.md",
      content: "[NOTE]\nKept as typed.\n",
      version: 1,
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const doc = await fx.get("viewer", `${drafts()}/${id}/documents/src-notes`);
    expect(doc.status, JSON.stringify(doc.json)).toBe(200);
    expect(doc.json.data).toMatchObject({
      id: "src-notes",
      path: "docs/notes.md",
      version: 2,
      content: "[NOTE]\nKept as typed.\n",
    });
    expect((await fx.get("viewer", `${drafts()}/${id}/documents/src-none`)).status).toBe(404);
    expect((await fx.get("outsider", `${drafts()}/${id}/documents/src-notes`)).status).toBe(404);
    const elsewhere = `/projects/${fx.payroll}/drafts/${id}/documents/src-notes`;
    expect((await fx.get("twoCo", elsewhere)).status).toBe(404);
  });

  test("a browser must send the version; nothing changes without it", async () => {
    const view = await newDraft();
    const id = view.draft.id as string;
    for (const [what, method, url, body] of writes(id, view)) {
      const res = await fx.send("engineer", method, url, body);
      expect([what, res.status, res.json.error?.code]).toEqual([what, 400, "INVALID_INPUT"]);
      // What an old tab shows: reloading it would empty the form, so copying comes first.
      expect(res.json.error?.message).toBe(
        "this page is out of date: copy what you typed, then reload the page, paste it back and save again",
      );
    }
    for (const version of ["1", 0, 1.5, null, -1]) {
      const res = await fx.send("engineer", "PUT", `${drafts()}/${id}/records/ctr.email`, {
        ...contract(view, "x"),
        version,
      });
      expect([version, res.status]).toEqual([version, 400]);
    }
    const retire = await fx.send("engineer", "DELETE", `${drafts()}/${id}/records/task.ui`);
    expect(retire.status).toBe(400);
    const submit = await fx.send("engineer", "POST", `${drafts()}/${id}/submit`, {});
    expect(submit.status).toBe(400);
    expect(await read(id)).toEqual(view);
  });

  test("a device may leave the version out (an older bridge); one it sends is checked", async () => {
    const credential = await fx.device("engineer", fx.billing);
    const view = await newDraft();
    const id = view.draft.id as string;
    const unversioned = await fx.sendAsDevice(
      credential,
      "PUT",
      `${drafts()}/${id}/records/ctr.email`,
      contract(view, "From an older bridge"),
    );
    expect(unversioned.status, JSON.stringify(unversioned.json)).toBe(200);
    expect(unversioned.json.data.draft.version).toBe(2);
    const retire = await fx.sendAsDevice(credential, "DELETE", `${drafts()}/${id}/records/task.ui`);
    expect(retire.json.data.draft.version).toBe(3);

    const stale = await fx.sendAsDevice(credential, "PUT", `${drafts()}/${id}/documents`, {
      sourceId: "src-notes",
      path: "docs/notes.md",
      content: "[NOTE]\n",
      version: 2,
    });
    expect([stale.status, stale.json.error?.details]).toEqual([
      409,
      ["DRAFT_CHANGED", "current version 3"],
    ]);
    const submit = await fx.sendAsDevice(credential, "POST", `${drafts()}/${id}/submit`, {
      version: 3,
    });
    expect(submit.status, JSON.stringify(submit.json)).toBe(200);
  });
});
