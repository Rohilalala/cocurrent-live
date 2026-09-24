import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 4 approver appointment (docs/company-dashboard/SPEC.md D3, D5): one approver per project,
 * appointed, replaced or cleared by a company admin in the dashboard, always a PM or engineer of
 * the project, with every change recorded. A company admin manages the slot without reading the
 * project's content.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("appointing the approver", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const url = () => `/projects/${fx.billing}/approver`;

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

  test("the company admin replaces the approver without being a member; each change is recorded", async () => {
    const res = await fx.send("admin", "PUT", url(), { userId: fx.ids.pm });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.approver).toMatchObject({ id: fx.ids.pm });
    // Still reads no content (D5).
    expect((await fx.get("admin", `/projects/${fx.billing}/overview`)).status).toBe(404);

    const seen = await fx.get("engineer", url());
    expect(seen.status).toBe(200);
    expect(seen.json.data.approver).toMatchObject({ id: fx.ids.pm });
    expect(seen.json.data.history[0]).toMatchObject({
      reason: "replaced",
      approver: { id: fx.ids.pm },
      previous: { id: fx.ids.approver },
      by: { id: fx.ids.admin },
    });
    const me = await fx.get("pm", "/me");
    expect(me.json.data.companies[0].projects[0]).toMatchObject({ isApprover: true });
  });

  test("only a company admin, in a browser, appoints; the target must be a PM or engineer", async () => {
    for (const who of ["pm", "engineer", "viewer"] as const) {
      expect([who, (await fx.send(who, "PUT", url(), { userId: fx.ids.engineer })).status]).toEqual(
        [who, 403],
      );
    }
    expect((await fx.send("outsider", "PUT", url(), { userId: fx.ids.engineer })).status).toBe(404);
    expect((await fx.send("operator", "PUT", url(), { userId: fx.ids.engineer })).status).toBe(404);
    const device = await fx.device("pm", fx.billing);
    expect((await fx.sendAsDevice(device, "PUT", url(), { userId: fx.ids.engineer })).status).toBe(
      403,
    );
    for (const target of [fx.ids.viewer, fx.ids.admin, fx.ids.outsider]) {
      expect((await fx.send("admin", "PUT", url(), { userId: target })).status).toBe(400);
    }
    expect((await fx.send("admin", "PUT", url(), { userId: fx.ids.pm, extra: true })).status).toBe(
      400,
    );
  });

  test("clearing the slot stops every approval until someone is appointed again", async () => {
    const cleared = await fx.send("admin", "PUT", url(), { userId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.data.approver).toBeNull();
    const leads = await pool.query(
      "SELECT 1 FROM collab_project_leads WHERE pilot_project_id = $1",
      [fx.billing],
    );
    expect(leads.rowCount).toBe(0);
    const history = (await fx.get("engineer", url())).json.data.history as { reason: string }[];
    expect(history.map((h) => h.reason)).toEqual(["cleared", "replaced"]);

    const appointed = await fx.send("admin", "PUT", url(), { userId: fx.ids.approver });
    expect(appointed.status).toBe(200);
    expect(
      ((await fx.get("engineer", url())).json.data.history as { reason: string }[])[0]?.reason,
    ).toBe("appointed");
  });
});
