import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Person } from "./support/company-fixture.js";

/**
 * Slice 6 isolation sweep (docs/company-dashboard/SPEC.md §5 fixed rules, D4, D5): every read
 * path of the company dashboard, for everyone who must not read it. Out of scope is NOT_FOUND,
 * never FORBIDDEN (which would confirm the thing exists) and never content. The words planted in
 * Billing must not appear in anything an outsider receives, delivery included.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const SECRET = "quokkaplanted";

describe.skipIf(DATABASE_URL === "")("isolation across every read path", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const ids: Record<string, string> = {};

  /** Every project-content read in Billing. */
  const contentRoutes = () => {
    const p = `/projects/${fx.billing}`;
    return [
      `${p}/overview`,
      `${p}/collections/requirements`,
      `${p}/records/cmp.api`,
      `${p}/search?q=${SECRET}`,
      `${p}/drafts`,
      `${p}/drafts/${ids.draft}`,
      `${p}/spec/proposals`,
      `${p}/threads`,
      `${p}/threads/${ids.thread}`,
      `${p}/shares`,
      `${p}/rooms`,
      `${p}/rooms/${ids.room}`,
      `${p}/notes`,
      `${p}/knowledge`,
      `${p}/files`,
      `${p}/activity`,
    ];
  };
  /** Management reads a company admin outside the project may make (D5). */
  const managementRoutes = () => {
    const p = `/projects/${fx.billing}`;
    return [
      `${p}/members`,
      `${p}/approver`,
      `/settings/project/${fx.billing}`,
      `${p}/access-requests`,
    ];
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    const p = `/projects/${fx.billing}`;
    const thread = await fx.send("pm", "POST", `${p}/threads`, {
      title: `About the ${SECRET}`,
      body: `The ${SECRET} goes here.`,
    });
    ids.thread = thread.json.data.id as string;
    await fx.send("engineer", "POST", `${p}/shares`, { title: SECRET, body: `A ${SECRET} tip.` });
    const room = await fx.send("pm", "POST", `${p}/rooms`, { title: `Room ${SECRET}` });
    ids.room = room.json.data.id as string;
    const draft = await fx.send("pm", "POST", `${p}/drafts`, { title: `Draft ${SECRET}` });
    ids.draft = draft.json.data.draft.id as string;
    for (const id of [ids.thread, ids.room, ids.draft]) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test.each(["operator", "outsider"] as Person[])(
    "%s reads nothing of Billing: every path is NOT_FOUND and says nothing",
    async (who) => {
      for (const url of [...contentRoutes(), ...managementRoutes()]) {
        const res = await fx.get(who, url);
        expect([url, res.status]).toEqual([url, 404]);
        expect(JSON.stringify(res.json)).not.toContain(SECRET);
      }
    },
  );

  test("a company admin outside Billing manages it but reads none of its content", async () => {
    for (const url of contentRoutes()) {
      const res = await fx.get("admin", url);
      expect([url, res.status]).toEqual([url, 404]);
      expect(JSON.stringify(res.json)).not.toContain(SECRET);
    }
    for (const url of managementRoutes()) {
      const res = await fx.get("admin", url);
      expect([url, res.status]).toEqual([url, 200]);
      expect(JSON.stringify(res.json)).not.toContain(SECRET);
    }
  });

  test("a session paired to another project reads nothing of Billing, and its delivery carries none of it", async () => {
    const payroll = await fx.device("twoCo", fx.payroll);
    const own = await fx.device("twoCo", fx.billing);
    for (const url of [...contentRoutes(), ...managementRoutes()]) {
      // A browser-only route answers 401 to every session, its own project's included: the same
      // answer whatever the project, so it says nothing. Everything else is NOT_FOUND.
      const browserOnly = (await fx.getAsDevice(own, url)).status === 401;
      const res = await fx.getAsDevice(payroll, url);
      expect([url, res.status]).toEqual([url, browserOnly ? 401 : 404]);
      expect(JSON.stringify(res.json)).not.toContain(SECRET);
    }
    const delivered = await fx.getAsDevice(payroll, "/collab/context");
    expect(delivered.status).toBe(200);
    expect(JSON.stringify(delivered.json)).not.toContain(SECRET);
  });

  test("ids from Billing are not found under another project, even by someone in both", async () => {
    const q = `/projects/${fx.payroll}`;
    for (const url of [
      `${q}/threads/${ids.thread}`,
      `${q}/rooms/${ids.room}`,
      `${q}/drafts/${ids.draft}`,
    ]) {
      const res = await fx.get("twoCo", url);
      expect([url, res.status]).toEqual([url, 404]);
    }
    const search = await fx.get("twoCo", `${q}/search?q=${SECRET}`);
    expect(search.status).toBe(200);
    expect(JSON.stringify(search.json)).not.toContain(SECRET);
  });

  test("a viewer reads Billing but writes nothing, and a viewer's session writes nothing either", async () => {
    for (const url of contentRoutes()) {
      const res = await fx.get("viewer", url);
      expect([url, res.status]).toEqual([url, 200]);
    }
    const p = `/projects/${fx.billing}`;
    const writes: [string, unknown][] = [
      [`${p}/threads`, { title: "t", body: "b" }],
      [`${p}/threads/${ids.thread}/messages`, { body: "b" }],
      [`${p}/shares`, { title: "t", body: "b" }],
      [`${p}/rooms`, { title: "t" }],
      [`${p}/drafts`, { title: "t" }],
    ];
    const device = await fx.device("viewer", fx.billing);
    for (const [url, payload] of writes) {
      expect([url, (await fx.send("viewer", "POST", url, payload)).status]).toEqual([url, 403]);
      expect([url, (await fx.sendAsDevice(device, "POST", url, payload)).status]).toEqual([
        url,
        403,
      ]);
    }
  });

  test("company-level reads stay inside the company", async () => {
    const c = `/companies/${fx.north}`;
    for (const url of [`${c}/members`, `${c}/teams`, `${c}/projects`, `${c}/operator-actions`]) {
      for (const who of ["operator", "outsider"] as Person[]) {
        const res = await fx.get(who, url);
        expect([who, url, res.status]).toEqual([who, url, 404]);
      }
    }
    for (const url of [`/settings/company/${fx.north}`, `/settings/user/${fx.ids.pm}`]) {
      expect([url, (await fx.get("outsider", url)).status]).toEqual([url, 404]);
    }
  });
});
