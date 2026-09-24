import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { HOST, companyFixture, type CompanyFixture } from "./support/company-fixture.js";
import { intentFor } from "./support/m4-fixture.js";

/**
 * Defects found by the independent review of PR #8 (2026-09-24), each pinned by a test that
 * failed before its fix: rooms left unclosable by a removed member, approver and membership
 * races, deliveries that changed without moving the vector, an in-room hash mismatch, viewer
 * writes on legacy routes, and a room opened during an approval.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(DATABASE_URL === "")("review fixes", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const p = () => `/projects/${fx.billing}`;
  const op = (device: string, name: string, args: Record<string, unknown>) =>
    fx.sendAsDevice(device, "POST", `/operations/${name}`, {
      protocolVersion: "0.2.0",
      requestId: `rq.fix.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    });
  const memberIdOf = async (project: string, userId: string) =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_membership_records WHERE project_id = $1 AND user_id = $2",
        [project, userId],
      )
    ).rows[0]?.id as string;
  const vectorOf = async (device: string) =>
    (await fx.getAsDevice(device, "/collab/context")).json.data.vector as {
      contextRevision: number;
    };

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

  test("a room still closes when the only sessions left belong to people no longer in the project", async () => {
    const room = (await fx.send("pm", "POST", `${p()}/rooms`, { title: "Leftover" })).json.data;
    const device = await fx.device("twoCo", fx.billing);
    expect((await op(device, "project.join", { projectId: room.roomId })).status).toBe(200);
    await op(device, "define", { intent: intentFor("task.api", ["src/left.ts"]) });
    const removed = await fx.send(
      "pm",
      "DELETE",
      `${p()}/members/${await memberIdOf(fx.billing, fx.ids.twoCo)}`,
    );
    expect(removed.status).toBe(200);
    const closed = await fx.send("pm", "POST", `${p()}/rooms/${room.id as string}/close`, {});
    expect(closed.status, JSON.stringify(closed.json)).toBe(200);
    // The room view says the session's person has left the project.
    const view = await fx.get("pm", `${p()}/rooms/${room.id as string}`);
    expect(view.json.data.participants[0]).toMatchObject({ removed: true });
    await fx.send("pm", "POST", `${p()}/members`, {
      userId: fx.ids.twoCo,
      authority: "member",
      taskRole: "frontend",
    });
  });

  test("demoting the approver to viewer and re-appointing them cannot interleave", async () => {
    await fx.send("admin", "PUT", `${p()}/approver`, { userId: fx.ids.engineer });
    const engineer = await memberIdOf(fx.billing, fx.ids.engineer);
    const hold = await pool.connect();
    try {
      await hold.query("BEGIN");
      await hold.query("SELECT 1 FROM pilot_projects WHERE id = $1 FOR UPDATE", [fx.billing]);
      const demote = fx.send("pm", "PATCH", `${p()}/members/${engineer}`, { authority: "viewer" });
      await pause(150);
      const reappoint = fx.send("admin", "PUT", `${p()}/approver`, { userId: fx.ids.engineer });
      await pause(150);
      await hold.query("COMMIT");
      expect((await demote).status).toBe(200);
      await reappoint;
    } finally {
      hold.release();
    }
    // Whatever the order, a viewer never holds the slot.
    const lead = await pool.query<{ lead_user_id: string }>(
      "SELECT lead_user_id FROM collab_project_leads WHERE pilot_project_id = $1",
      [fx.billing],
    );
    expect(lead.rows).toEqual([]);
    await fx.send("pm", "PATCH", `${p()}/members/${engineer}`, { authority: "member" });
    await fx.send("admin", "PUT", `${p()}/approver`, { userId: fx.ids.approver });
  });

  test("an addition to a project waits for a company removal and is then refused", async () => {
    const asked = await fx.send("viewer", "POST", `/projects/${fx.mobile}/access-requests`, {
      role: "viewer",
    });
    expect(asked.status).toBe(201);
    const hold = await pool.connect();
    try {
      await hold.query("BEGIN");
      await hold.query(
        "DELETE FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
        [fx.north, fx.ids.viewer],
      );
      let settled = false;
      const approve = fx.send(
        "admin",
        "POST",
        `/projects/${fx.mobile}/access-requests/${asked.json.data.id as string}/approve`,
        { taskRole: "observer" },
      );
      void approve.then(() => (settled = true));
      await pause(200);
      expect(settled).toBe(false); // it waits on the removal
      await hold.query("COMMIT");
      expect((await approve).status).toBe(404); // and then finds no company member
    } finally {
      hold.release();
    }
    const joined = await pool.query(
      "SELECT 1 FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [fx.mobile, fx.ids.viewer],
    );
    expect(joined.rowCount).toBe(0);
  });

  test("a company removal takes every project membership, even one added while it waited", async () => {
    const hold = await pool.connect();
    try {
      await hold.query("BEGIN");
      // An addition in flight: it holds the company row the removal must lock first.
      await hold.query(
        `SELECT 1 FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2 FOR SHARE`,
        [fx.north, fx.ids.approver],
      );
      const removal = fx.send(
        "admin",
        "DELETE",
        `/companies/${fx.north}/members/${fx.ids.approver}`,
      );
      await pause(200);
      await hold.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', 'mobile')`,
        [randomUUID(), fx.mobile, fx.ids.approver],
      );
      await hold.query("COMMIT");
      expect((await removal).status).toBe(200);
    } finally {
      hold.release();
    }
    const left = await pool.query(
      "SELECT 1 FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [fx.mobile, fx.ids.approver],
    );
    expect(left.rowCount).toBe(0);
  });

  test("changing whether shares reach sessions, or a team placement, moves the context revision", async () => {
    const device = await fx.device("engineer", fx.billing);
    const before = await vectorOf(device);
    const settings = await fx.get("pm", `/settings/project/${fx.billing}`);
    await fx.send("pm", "PUT", `/settings/project/${fx.billing}`, {
      expectedRevision: settings.json.data.revision,
      settings: { sharing: { deliverToSessions: false } },
    });
    const afterSettings = await vectorOf(device);
    expect(afterSettings.contextRevision).toBeGreaterThan(before.contextRevision);

    // A team share exists, so who is in the team changes what the engineer's session receives.
    const team = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, { name: "Ledger" });
    await fx.send("admin", "PUT", `/companies/${fx.north}/people/${fx.ids.pm}/team`, {
      teamId: team.json.data.id,
    });
    const back = await fx.get("pm", `/settings/project/${fx.billing}`);
    await fx.send("pm", "PUT", `/settings/project/${fx.billing}`, {
      expectedRevision: back.json.data.revision,
      settings: {},
    });
    await fx.send("pm", "POST", `${p()}/shares`, {
      title: "Ledger",
      body: "Pair at ten.",
      audience: "team",
    });
    const again = await vectorOf(device);
    await fx.send("admin", "PUT", `/companies/${fx.north}/people/${fx.ids.engineer}/team`, {
      teamId: team.json.data.id,
    });
    const moved = await fx.getAsDevice(device, "/collab/context");
    expect(moved.json.data.vector.contextRevision).toBeGreaterThan(again.contextRevision);
    expect(moved.json.data.stable.renderedContext).toContain("Pair at ten.");
  });

  test("inside a room, the current-context read and the delivery name the same pilot bundle", async () => {
    const room = (await fx.send("pm", "POST", `${p()}/rooms`, { title: "Same hash" })).json.data;
    const device = await fx.device("engineer", fx.billing);
    const joined = await op(device, "project.join", { projectId: room.roomId });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const delivered = await fx.getAsDevice(device, "/collab/context");
    const current = await fx.getAsDevice(device, "/context/current");
    expect(current.json.data.bundle.bundleHash).toBe(
      delivered.json.data.stable.sections.pilot.bundleHash,
    );
    await op(device, "project.leave", {});
  });

  test("viewers write nothing through the legacy proposal and upload routes", async () => {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'viewer', 'observer')`,
      [randomUUID(), fx.mobile, fx.ids.twoCo],
    );
    const proposal = await fx.send("twoCo", "POST", `/projects/${fx.mobile}/proposals`, {
      title: "From a viewer",
      requestedChange: "x",
      rationale: "y",
    });
    expect(proposal.status).toBe(403);
    const device = await fx.device("twoCo", fx.mobile);
    const upload = await fx.app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${fx.mobile}/files`,
      headers: {
        authorization: `Bearer ${device}`,
        host: HOST,
        "content-type": "text/plain",
        "x-cocurrent-filename": "notes.txt",
      },
      payload: "hello",
    });
    expect(upload.statusCode).toBe(403);
  });

  test("a room opened during an approval waits for it, so it starts at the approved revision", async () => {
    // An approval needs an approver; earlier tests removed the fixture's.
    const appointed = await fx.send("admin", "PUT", `${p()}/approver`, { userId: fx.ids.engineer });
    expect(appointed.status, JSON.stringify(appointed.json)).toBe(200);
    const hold = await pool.connect();
    try {
      await hold.query("BEGIN");
      // An approval in progress holds the project's lead row.
      await hold.query(
        "SELECT 1 FROM collab_project_leads WHERE pilot_project_id = $1 FOR UPDATE",
        [fx.billing],
      );
      let settled = false;
      const opening = fx.send("pm", "POST", `${p()}/rooms`, { title: "During approval" });
      void opening.then(() => (settled = true));
      await pause(300);
      expect(settled).toBe(false);
      await hold.query("ROLLBACK");
      expect((await opening).status).toBe(201);
    } finally {
      hold.release();
    }
  });
});
