import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { reviewSpecProposal } from "../src/collab/spec.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Person } from "./support/company-fixture.js";

/**
 * Slice 2 review and decision routes (docs/company-dashboard/SPEC.md D2, D3): every member reads a
 * proposal's review, which is the approved-spec engine's own diff and impact plus the sessions
 * holding affected tasks; only the designated approver decides, in a browser, with a password.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Node = Record<string, any>;

describe.skipIf(DATABASE_URL === "")("company dashboard review", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const base = () => `/projects/${fx.billing}`;

  /** A submitted draft by `who` that edits req.email's description (so tasks are affected). */
  async function proposal(
    who: Person = "approver",
    text = "Confirmed before it replaces the old one.",
  ) {
    const created = await fx.send(who, "POST", `${base()}/drafts`, { title: `Email: ${text}` });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const draft = created.json.data;
    const node = structuredClone(draft.graph.nodes.find((n: Node) => n.id === "req.email"));
    node.description = `${node.description} ${text}`;
    const edges = draft.graph.edges.filter((e: Node) => e.from === "req.email");
    const put = await fx.send(who, "PUT", `${base()}/drafts/${draft.draft.id}/records/req.email`, {
      node,
      edges,
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const submitted = await fx.send(who, "POST", `${base()}/drafts/${draft.draft.id}/submit`, {});
    expect(submitted.status, JSON.stringify(submitted.json)).toBe(200);
    return submitted.json.data as { proposalId: string; proposalDigest: string };
  }

  /** LABELLED FIXTURE: an open room with the engineer's session declaring `taskIds` (HD-B rooms). */
  async function sessionOn(taskIds: string[], title = "Email work") {
    const room = randomUUID();
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
      [`ws.${room}`],
    );
    await pool.query(
      `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title, spec_revision)
       VALUES ($1, $2, $3, $4, 1)`,
      [room, `ws.${room}`, fx.billing, title],
    );
    const device = randomUUID();
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'maya-laptop', $4)`,
      [device, fx.billing, fx.ids.engineer, credentialDigest(randomBytes(32).toString("hex"))],
    );
    const member = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [fx.billing, fx.ids.engineer],
    );
    const participant = randomUUID();
    await pool.query(
      "INSERT INTO collab_participants (id, room_id, device_id, member_id) VALUES ($1, $2, $3, $4)",
      [participant, room, device, member.rows[0]?.id],
    );
    const request = randomUUID();
    await pool.query(
      `INSERT INTO collab_intent_requests
         (id, participant_id, request_id, kind, requested, outcome, based_on_revision, resulting_revision)
       VALUES ($1, $2, 'req.fixture', 'define', '{}', 'admitted', 0, 1)`,
      [request, participant],
    );
    await pool.query(
      `INSERT INTO collab_intents
         (participant_id, revision, lease_id, spec_revision, task_ids, requirement_ids, contract_ids,
          consumes_contract_ids, planned_paths, interfaces, summary, admitted_by_request)
       VALUES ($1, 1, $2, 1, $3, '{}', '{}', '{}', '{}', '[]', 'fixture intent', $4)`,
      [participant, randomUUID(), taskIds, request],
    );
    return room;
  }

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

  describe("reading proposals", () => {
    test("members list proposals newest first with their drafts' titles; outsiders get 404", async () => {
      const first = await proposal("approver", "First.");
      const second = await proposal("pm", "Second.");
      const list = await fx.get("viewer", `${base()}/spec/proposals`);
      expect(list.status).toBe(200);
      const rows = list.json.data.proposals as { id: string; title: string; state: string }[];
      expect(rows.slice(0, 2).map((r) => r.id)).toEqual([second.proposalId, first.proposalId]);
      expect(rows[0]).toMatchObject({ title: "Email: Second.", state: "pending" });
      expect(rows[0]).toMatchObject({ submittedBy: { id: fx.ids.pm } });
      for (const who of ["admin", "outsider", "operator"] as const) {
        expect([who, (await fx.get(who, `${base()}/spec/proposals`)).status]).toEqual([who, 404]);
        expect([
          who,
          (await fx.get(who, `${base()}/spec/proposals/${first.proposalId}`)).status,
        ]).toEqual([who, 404]);
      }
      expect(
        (await fx.get("twoCo", `/projects/${fx.payroll}/spec/proposals/${first.proposalId}`))
          .status,
      ).toBe(404);
    });

    test("the review is the engine's own diff and impact, with records before and after and the sessions on affected tasks", async () => {
      const p = await proposal();
      const engine = await reviewSpecProposal(
        pool,
        { kind: "user", userId: fx.ids.engineer },
        { pilotProjectId: fx.billing, proposalId: p.proposalId },
      );
      expect(engine.diff.affectedTaskIds.length).toBeGreaterThan(0);
      const affected = engine.diff.affectedTaskIds[0] as string;
      const holding = await sessionOn([affected, "task.elsewhere"]);
      await sessionOn(["task.elsewhere"], "Unrelated work");

      const res = await fx.get("engineer", `${base()}/spec/proposals/${p.proposalId}`);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const data = res.json.data;
      expect(data.proposal).toMatchObject({
        id: p.proposalId,
        state: "pending",
        baseRevision: 1,
        currentRevision: 1,
        stale: false,
        approvable: true,
        proposalDigest: p.proposalDigest,
      });
      expect(data.diff).toEqual(engine.diff);
      const change = (data.changes as Node[]).find((c) => c.id === "req.email");
      expect(change).toMatchObject({
        change: "changed",
        kind: "requirement",
        collection: "requirements",
      });
      expect(change?.after.description).toContain("Confirmed before it replaces the old one.");
      expect(change?.before.description).not.toContain("Confirmed before it replaces the old one.");
      expect(data.sessions).toEqual([
        expect.objectContaining({
          roomId: holding,
          roomTitle: "Email work",
          person: { id: fx.ids.engineer, name: expect.any(String) },
          device: "maya-laptop",
          taskIds: [affected],
        }),
      ]);
      expect(data.canDecide).toBe(false);
      expect(
        (await fx.get("approver", `${base()}/spec/proposals/${p.proposalId}`)).json.data.canDecide,
      ).toBe(true);
    });
  });
});
