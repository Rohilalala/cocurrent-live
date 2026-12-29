import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import {
  ORIGIN,
  HOST,
  PASSWORD,
  companyFixture,
  type CompanyFixture,
} from "./support/company-fixture.js";

/**
 * Slice 4 operator console (docs/company-dashboard/SPEC.md D4): the Cocurrent operator sees each
 * company as counts, never content, and helps with support actions: restore an admin, reset a
 * password, sign someone out everywhere, revoke their devices, disable or enable them. Every
 * action is recorded where that company's admins can read it.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("the operator console", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let usernames: Record<string, string> = {};

  const login = async (username: string, password: string) =>
    fx.app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username, password },
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    const rows = await pool.query<{ id: string; username: string }>(
      "SELECT id, username FROM pilot_users",
    );
    usernames = Object.fromEntries(rows.rows.map((r) => [r.id, r.username]));
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("the operator sees every company as counts only; nobody else sees the console", async () => {
    const res = await fx.get("operator", "/operator/companies");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const north = (res.json.data.companies as Record<string, any>[]).find((c) => c.id === fx.north);
    // An aggregate only (D4): what is stored, against the limit.
    expect(north).toMatchObject({
      members: 6,
      projects: 2,
      storageBytes: 0,
      storageLimitBytes: 5 * 1024 ** 3,
    });
    expect(north?.admins).toEqual([expect.objectContaining({ id: fx.ids.admin })]);
    expect(Object.keys(north ?? {}).toSorted()).toEqual(
      [
        "admins",
        "devices",
        "id",
        "lastActivityAt",
        "members",
        "name",
        "projects",
        "storageBytes",
        "storageLimitBytes",
      ].toSorted(),
    );
    for (const who of ["admin", "pm", "outsider"] as const) {
      expect([who, (await fx.get(who, "/operator/companies")).status]).toEqual([who, 404]);
    }
  });

  test("restoring an admin makes the person an admin of that company, recorded for its admins", async () => {
    const url = `/operator/companies/${fx.north}/admins`;
    // Granting access re-checks the operator's own password.
    expect((await fx.send("operator", "POST", url, { userId: fx.ids.pm })).status).toBe(400);
    expect(
      (await fx.send("operator", "POST", url, { userId: fx.ids.pm, password: "wrong one" })).status,
    ).toBe(403);
    expect(
      (await fx.send("operator", "POST", url, { userId: fx.ids.outsider, password: PASSWORD }))
        .status,
    ).toBe(
      404, // not a member of North
    );
    const res = await fx.send("operator", "POST", url, { userId: fx.ids.pm, password: PASSWORD });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const role = await pool.query(
      "SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [fx.north, fx.ids.pm],
    );
    expect(role.rows).toEqual([{ role: "admin" }]);
    const log = await fx.get("admin", `/companies/${fx.north}/operator-actions`);
    expect(log.status).toBe(200);
    expect(log.json.data.actions[0]).toMatchObject({
      action: "admin.restored",
      target: { id: fx.ids.pm },
      actor: { id: fx.ids.operator },
    });
    expect((await fx.get("engineer", `/companies/${fx.north}/operator-actions`)).status).toBe(403);
    expect((await fx.get("outsider", `/companies/${fx.north}/operator-actions`)).status).toBe(404);
    expect(
      (
        await fx.send("admin", "POST", `/operator/companies/${fx.north}/admins`, {
          userId: fx.ids.viewer,
          password: PASSWORD,
        })
      ).status,
    ).toBe(404);
  });

  test("a password reset signs the person out and the new password works", async () => {
    expect((await fx.get("engineer", "/me")).status).toBe(200);
    const res = await fx.send("operator", "POST", `/operator/users/${fx.ids.engineer}/password`, {
      newPassword: "a brand new passphrase",
      password: PASSWORD,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await fx.get("engineer", "/me")).status).toBe(401);
    expect((await login(usernames[fx.ids.engineer] as string, PASSWORD)).statusCode).toBe(401);
    expect(
      (await login(usernames[fx.ids.engineer] as string, "a brand new passphrase")).statusCode,
    ).toBe(200);
    expect(
      (
        await fx.send("operator", "POST", `/operator/users/${fx.ids.engineer}/password`, {
          newPassword: "short",
          password: PASSWORD,
        })
      ).status,
    ).toBe(400);
  });

  test("sign out everywhere, revoke devices, disable and enable", async () => {
    const device = await fx.device("twoCo", fx.billing);
    expect((await fx.get("twoCo", "/me")).status).toBe(200);
    expect(
      (await fx.send("operator", "POST", `/operator/users/${fx.ids.twoCo}/sign-out`, {})).status,
    ).toBe(200);
    expect((await fx.get("twoCo", "/me")).status).toBe(401);

    expect((await fx.getAsDevice(device, `/projects/${fx.billing}/overview`)).status).toBe(200);
    expect(
      (await fx.send("operator", "POST", `/operator/users/${fx.ids.twoCo}/revoke-devices`, {}))
        .status,
    ).toBe(200);
    expect((await fx.getAsDevice(device, `/projects/${fx.billing}/overview`)).status).toBe(401);

    expect(
      (await fx.send("operator", "POST", `/operator/users/${fx.ids.twoCo}/disable`, {})).status,
    ).toBe(200);
    expect((await login(usernames[fx.ids.twoCo] as string, PASSWORD)).statusCode).toBe(401);
    const users = await fx.get("operator", "/operator/users");
    const twoCo = (
      users.json.data.users as { id: string; disabled: boolean; companies: { id: string }[] }[]
    ).find((u) => u.id === fx.ids.twoCo);
    expect(twoCo).toMatchObject({ disabled: true });
    expect(twoCo?.companies.map((c) => c.id).toSorted()).toEqual([fx.north, fx.south].toSorted());
    expect(
      (
        await fx.send("operator", "POST", `/operator/users/${fx.ids.twoCo}/enable`, {
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);
    expect((await login(usernames[fx.ids.twoCo] as string, PASSWORD)).statusCode).toBe(200);
    expect(
      (await fx.send("operator", "POST", `/operator/users/${fx.ids.operator}/disable`, {})).status,
    ).toBe(409);

    expect((await fx.get("admin", "/operator/users")).status).toBe(404);

    // Recorded for both companies twoCo belongs to.
    const actions = await pool.query<{ organization_id: string; action: string }>(
      "SELECT organization_id, action FROM pilot_operator_actions WHERE target_user_id = $1",
      [fx.ids.twoCo],
    );
    for (const org of [fx.north, fx.south]) {
      expect(
        actions.rows
          .filter((r) => r.organization_id === org)
          .map((r) => r.action)
          .toSorted(),
      ).toEqual(
        ["devices.revoked", "sessions.revoked", "user.disabled", "user.enabled"].toSorted(),
      );
    }
  });

  test("disabling someone mid-session stops their session and devices at once", async () => {
    const device = await fx.device("viewer", fx.billing);
    expect((await fx.get("viewer", "/me")).status).toBe(200);
    expect((await fx.getAsDevice(device, `/projects/${fx.billing}/overview`)).status).toBe(200);
    expect(
      (await fx.send("operator", "POST", `/operator/users/${fx.ids.viewer}/disable`, {})).status,
    ).toBe(200);
    expect((await fx.get("viewer", "/me")).status).toBe(401);
    expect((await fx.getAsDevice(device, `/projects/${fx.billing}/overview`)).status).toBe(401);
    // Enabling again does not bring the old session back.
    await fx.send("operator", "POST", `/operator/users/${fx.ids.viewer}/enable`, {
      password: PASSWORD,
    });
    expect((await fx.get("viewer", "/me")).status).toBe(401);
  });
});
