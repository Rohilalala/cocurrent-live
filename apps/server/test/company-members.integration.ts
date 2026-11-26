import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 4 membership (docs/company-dashboard/SPEC.md D5, D12): company admins manage the company
 * and make PMs; PMs manage engineers and viewers; removing someone stops their access at once and
 * keeps their history; a company member can ask to join a project; the approver slot empties when
 * its holder leaves or becomes a viewer.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("company and project membership", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let tag = "";
  const company = () => `/companies/${fx.north}`;
  const memberIdOf = async (project: string, userId: string) =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_membership_records WHERE project_id = $1 AND user_id = $2",
        [project, userId],
      )
    ).rows[0]?.id as string;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    const u = await pool.query<{ username: string }>(
      "SELECT username FROM pilot_users WHERE id = $1",
      [fx.ids.outsider],
    );
    tag = (u.rows[0]?.username ?? "").split("-").at(-1) ?? "";
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  describe("company members", () => {
    test("members read the company's people; outsiders and the operator do not", async () => {
      const res = await fx.get("engineer", `${company()}/members`);
      expect(res.status).toBe(200);
      const people = res.json.data.members as { user: { id: string }; role: string }[];
      expect(people.find((p) => p.user.id === fx.ids.admin)?.role).toBe("admin");
      expect(people.some((p) => p.user.id === fx.ids.outsider)).toBe(false);
      for (const who of ["outsider", "operator"] as const) {
        expect([who, (await fx.get(who, `${company()}/members`)).status]).toEqual([who, 404]);
      }
    });

    test("only a company admin adds people, by username, and changes roles; the last admin stays", async () => {
      const body = { username: `outsider-${tag}`, role: "member" };
      expect((await fx.send("pm", "POST", `${company()}/members`, body)).status).toBe(403);
      const added = await fx.send("admin", "POST", `${company()}/members`, body);
      expect(added.status, JSON.stringify(added.json)).toBe(201);
      expect((await fx.send("admin", "POST", `${company()}/members`, body)).status).toBe(409);
      expect(
        (
          await fx.send("admin", "POST", `${company()}/members`, {
            username: "nobody-here",
            role: "member",
          })
        ).status,
      ).toBe(404);
      const demoteLast = await fx.send("admin", "PATCH", `${company()}/members/${fx.ids.admin}`, {
        role: "member",
      });
      expect(demoteLast.status).toBe(409);
      const promoted = await fx.send("admin", "PATCH", `${company()}/members/${fx.ids.outsider}`, {
        role: "admin",
      });
      expect(promoted.status).toBe(200);
      expect(
        (
          await fx.send("admin", "PATCH", `${company()}/members/${fx.ids.outsider}`, {
            role: "member",
          })
        ).status,
      ).toBe(200);
    });

    test("removing someone from the company ends every project membership and approver slot there, and keeps history", async () => {
      // The approver has a paired device and a proposal on record.
      const secret = randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
         VALUES ($1, $2, $3, 'laptop', $4)`,
        [randomUUID(), fx.billing, fx.ids.approver, credentialDigest(secret)],
      );
      expect((await fx.getAsDevice(secret, `/projects/${fx.billing}/overview`)).status).toBe(200);

      expect(
        (await fx.send("pm", "DELETE", `${company()}/members/${fx.ids.approver}`)).status,
      ).toBe(403);
      const removed = await fx.send("admin", "DELETE", `${company()}/members/${fx.ids.approver}`);
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);

      expect((await fx.getAsDevice(secret, `/projects/${fx.billing}/overview`)).status).toBe(401);
      const record = await pool.query(
        "SELECT removed_at IS NOT NULL AS removed FROM pilot_membership_records WHERE project_id = $1 AND user_id = $2",
        [fx.billing, fx.ids.approver],
      );
      expect(record.rows).toEqual([{ removed: true }]);
      const lead = await fx.get("pm", `/projects/${fx.billing}/approver`);
      expect(lead.json.data.approver).toBeNull();
      expect(lead.json.data.history[0]).toMatchObject({ reason: "cleared", by: null });
      // The revision the approver approved still names them.
      const overview = await fx.get("pm", `/projects/${fx.billing}/overview`);
      expect(overview.json.data.activeRevision.approvedBy).toMatchObject({ id: fx.ids.approver });
      expect(
        (await fx.send("admin", "DELETE", `${company()}/members/${fx.ids.admin}`)).status,
      ).toBe(409);
    });
  });

  describe("project members", () => {
    test("a PM removes an engineer with room history; re-adding restores the same membership", async () => {
      const memberId = await memberIdOf(fx.billing, fx.ids.twoCo);
      // Room history references the membership.
      const room = randomUUID();
      await pool.query(
        "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
        [`ws.${room}`],
      );
      await pool.query(
        `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, 'Room')`,
        [room, `ws.${room}`, fx.billing],
      );
      const device = randomUUID();
      await pool.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
         VALUES ($1, $2, $3, 'd', $4)`,
        [device, fx.billing, fx.ids.twoCo, credentialDigest(randomBytes(32).toString("hex"))],
      );
      await pool.query(
        "INSERT INTO collab_participants (id, room_id, device_id, member_id) VALUES ($1, $2, $3, $4)",
        [randomUUID(), room, device, memberId],
      );

      const removed = await fx.send("pm", "DELETE", `/projects/${fx.billing}/members/${memberId}`);
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);
      expect((await fx.get("twoCo", `/projects/${fx.billing}/overview`)).status).toBe(404);
      const members = await fx.get("pm", `/projects/${fx.billing}/members`);
      expect(
        (members.json.data as { userId: string }[]).some((m) => m.userId === fx.ids.twoCo),
      ).toBe(false);

      const back = await fx.send("pm", "POST", `/projects/${fx.billing}/members`, {
        userId: fx.ids.twoCo,
        authority: "viewer",
        taskRole: "frontend",
      });
      expect(back.status, JSON.stringify(back.json)).toBe(201);
      expect(back.json.data).toMatchObject({ memberId, authority: "viewer" });
      expect((await fx.get("twoCo", `/projects/${fx.billing}/overview`)).status).toBe(200);
    });

    test("a company admin outside the project reads its members to manage them; outsiders do not", async () => {
      const res = await fx.get("admin", `/projects/${fx.mobile}/members`);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(Array.isArray(res.json.data)).toBe(true);
      // Still no content.
      expect((await fx.get("admin", `/projects/${fx.mobile}/overview`)).status).toBe(404);
      expect((await fx.get("outsider", `/projects/${fx.mobile}/members`)).status).toBe(404);
    });

    test("a PM cannot remove a PM, and an engineer removes no one", async () => {
      const pmId = await memberIdOf(fx.billing, fx.ids.pm);
      expect(
        (await fx.send("pm", "DELETE", `/projects/${fx.billing}/members/${pmId}`)).status,
      ).toBe(403);
      const engineer = await memberIdOf(fx.billing, fx.ids.engineer);
      expect(
        (await fx.send("engineer", "DELETE", `/projects/${fx.billing}/members/${engineer}`)).status,
      ).toBe(403);
    });

    test("an approver made a viewer loses the slot", async () => {
      await fx.send("admin", "PUT", `/projects/${fx.billing}/approver`, {
        userId: fx.ids.engineer,
      });
      const engineer = await memberIdOf(fx.billing, fx.ids.engineer);
      const res = await fx.send("pm", "PATCH", `/projects/${fx.billing}/members/${engineer}`, {
        authority: "viewer",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const lead = await fx.get("pm", `/projects/${fx.billing}/approver`);
      expect(lead.json.data.approver).toBeNull();
      expect(lead.json.data.history[0]).toMatchObject({
        reason: "cleared",
        previous: { id: fx.ids.engineer },
      });
    });
  });

  describe("asking to join a project", () => {
    test("a company member sees the company's projects, asks to join, and a PM or admin decides", async () => {
      const projects = await fx.get("engineer", `${company()}/projects`);
      expect(projects.status).toBe(200);
      const mobile = (projects.json.data.projects as { id: string; member: boolean }[]).find(
        (p) => p.id === fx.mobile,
      );
      expect(mobile).toMatchObject({ member: false });

      const asked = await fx.send("engineer", "POST", `/projects/${fx.mobile}/access-requests`, {
        role: "engineer",
        message: "I am picking up the login work.",
      });
      expect(asked.status, JSON.stringify(asked.json)).toBe(201);
      expect(
        (
          await fx.send("engineer", "POST", `/projects/${fx.mobile}/access-requests`, {
            role: "viewer",
          })
        ).status,
      ).toBe(409);
      expect(
        // Not a company member (the earlier test made outsider one).
        (
          await fx.send("operator", "POST", `/projects/${fx.mobile}/access-requests`, {
            role: "viewer",
          })
        ).status,
      ).toBe(404);
      expect(
        (await fx.send("pm", "POST", `/projects/${fx.billing}/access-requests`, { role: "viewer" }))
          .status,
      ).toBe(409);

      expect((await fx.get("engineer", `/projects/${fx.mobile}/access-requests`)).status).toBe(404);
      const pending = await fx.get("admin", `/projects/${fx.mobile}/access-requests`);
      expect(pending.status).toBe(200);
      const request = (
        pending.json.data.requests as { id: string; role: string; user: { id: string } }[]
      )[0];
      expect(request).toMatchObject({ role: "engineer", user: { id: fx.ids.engineer } });

      const approved = await fx.send(
        "admin",
        "POST",
        `/projects/${fx.mobile}/access-requests/${request?.id}/approve`,
        { taskRole: "mobile" },
      );
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);
      expect((await fx.get("engineer", `/projects/${fx.mobile}/overview`)).status).toBe(200);
      const role = await pool.query(
        "SELECT authority, task_role FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
        [fx.mobile, fx.ids.engineer],
      );
      expect(role.rows).toEqual([{ authority: "member", task_role: "mobile" }]);

      const second = await fx.send("viewer", "POST", `/projects/${fx.mobile}/access-requests`, {
        role: "viewer",
      });
      const declined = await fx.send(
        "admin",
        "POST",
        `/projects/${fx.mobile}/access-requests/${second.json.data.id}/decline`,
        {},
      );
      expect(declined.status).toBe(200);
      expect((await fx.get("viewer", `/projects/${fx.mobile}/overview`)).status).toBe(404);
    });
  });
});
