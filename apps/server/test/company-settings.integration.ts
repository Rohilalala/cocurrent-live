import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 4 settings (docs/company-dashboard/SPEC.md D9, D10, D11): four scopes with closed
 * schemas, a revision each, and a history of every change. Project settings are written by PMs
 * and company admins, company settings by admins, team settings by admins and that team's
 * managers, personal settings by their owner. Every change is a human dashboard action.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("settings at four levels", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const project = () => `/settings/project/${fx.billing}`;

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

  test("a PM changes project settings; each change is recorded with before and after", async () => {
    const read = await fx.get("viewer", project());
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.data).toMatchObject({
      revision: 0,
      canEdit: false,
      effective: { rooms: { join: ["pm", "engineer"] } },
    });
    const put = await fx.send("pm", "PUT", project(), {
      expectedRevision: 0,
      settings: { rooms: { join: ["pm"] } },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data).toMatchObject({
      revision: 1,
      effective: { rooms: { join: ["pm"], create: ["pm"] } },
    });
    const history = await fx.get("engineer", `${project()}/history`);
    expect(history.json.data.history[0]).toMatchObject({
      before: {},
      after: { rooms: { join: ["pm"] } },
      by: { id: fx.ids.pm },
    });
  });

  test("who may write: PMs and company admins; never an engineer, a viewer, an outsider or a device", async () => {
    const body = { expectedRevision: 1, settings: { rooms: { join: ["pm", "engineer"] } } };
    for (const who of ["engineer", "viewer"] as const) {
      expect([who, (await fx.send(who, "PUT", project(), body)).status]).toEqual([who, 403]);
    }
    expect((await fx.send("outsider", "PUT", project(), body)).status).toBe(404);
    const device = await fx.device("pm", fx.billing);
    expect((await fx.sendAsDevice(device, "PUT", project(), body)).status).toBe(403);
    const byAdmin = await fx.send("admin", "PUT", project(), body);
    expect(byAdmin.status, JSON.stringify(byAdmin.json)).toBe(200);
  });

  test("a stale revision, an unknown key, a wrong type and a viewer in a role list are refused", async () => {
    expect(
      (await fx.send("pm", "PUT", project(), { expectedRevision: 0, settings: {} })).status,
    ).toBe(409);
    for (const settings of [
      { rooms: { join: ["pm"], anyoneMayApprove: true } },
      { approvals: {} },
      { rooms: { sessionsMayCreate: "yes" } },
      { rooms: { join: ["viewer"] } },
      { sharing: { roles: ["pm", "admin"] } },
    ]) {
      const res = await fx.send("pm", "PUT", project(), { expectedRevision: 2, settings });
      expect([JSON.stringify(settings), res.status]).toEqual([JSON.stringify(settings), 400]);
    }
  });

  test("company defaults reach projects that have not set their own; a project's own setting wins", async () => {
    const company = `/settings/company/${fx.north}`;
    expect(
      (await fx.send("pm", "PUT", company, { expectedRevision: 0, settings: {} })).status,
    ).toBe(403);
    const put = await fx.send("admin", "PUT", company, {
      expectedRevision: 0,
      settings: { projectDefaults: { rooms: { sessionsMayCreate: false } } },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES (gen_random_uuid(), $1, $2, 'pm', 'lead')`,
      [fx.mobile, fx.ids.pm],
    );
    const mobile = await fx.get("pm", `/settings/project/${fx.mobile}`);
    expect(mobile.json.data.effective.rooms.sessionsMayCreate).toBe(false);
    await fx.send("pm", "PUT", project(), {
      expectedRevision: 2,
      settings: { rooms: { join: ["pm", "engineer"], sessionsMayCreate: true } },
    });
    expect((await fx.get("pm", project())).json.data.effective.rooms.sessionsMayCreate).toBe(true);
  });

  test("team settings belong to admins and that team's managers; personal settings to their owner", async () => {
    const team = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, { name: "Web" });
    const teamUrl = `/settings/team/${team.json.data.id as string}`;
    const body = { expectedRevision: 0, settings: { sharing: { defaultAudience: "team" } } };
    expect((await fx.send("pm", "PUT", teamUrl, body)).status).toBe(403);
    await fx.send(
      "admin",
      "PUT",
      `/companies/${fx.north}/teams/${team.json.data.id as string}/managers/${fx.ids.pm}`,
    );
    expect((await fx.send("pm", "PUT", teamUrl, body)).status).toBe(200);
    expect((await fx.get("outsider", teamUrl)).status).toBe(404);

    const mine = `/settings/user/${fx.ids.engineer}`;
    expect(
      (await fx.send("engineer", "PUT", mine, { expectedRevision: 0, settings: { theme: "dark" } }))
        .status,
    ).toBe(200);
    expect((await fx.get("pm", mine)).status).toBe(404);
    expect(
      (await fx.send("engineer", "PUT", mine, { expectedRevision: 1, settings: { theme: "neon" } }))
        .status,
    ).toBe(400);
    expect((await fx.get("engineer", mine)).json.data.effective).toEqual({ theme: "dark" });
  });

  test("company storage: an admin reads used and limit; nobody else does (CC-027)", async () => {
    const url = `/companies/${fx.north}/storage`;
    const read = await fx.get("admin", url);
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.data).toEqual({ usedBytes: 0, limitBytes: 5 * 1024 ** 3 });
    for (const who of ["pm", "engineer", "viewer"] as const) {
      expect([who, (await fx.get(who, url)).status]).toEqual([who, 403]);
    }
    expect((await fx.get("outsider", url)).status).toBe(404);
  });
});
