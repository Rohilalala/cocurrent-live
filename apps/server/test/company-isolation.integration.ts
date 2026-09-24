import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildDemoServer } from "../src/demo-server.js";
import type { DemoRuntime } from "../src/demo-runtime.js";
import { migrate } from "../src/migrate.js";
import { hashPassword } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";

/**
 * D4 and D5 on the existing pilot routes (docs/company-dashboard/SPEC.md): the operator reads no
 * company content, a company admin reads project content only as a project member, a disabled
 * account stops working at once, projects and members are created by company admins (and
 * engineers and viewers by the project's PM), and a company is created with its first admin.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";
const PASSWORD = "correct horse battery staple";

const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

type Res = { statusCode: number; payload: string };
const body = (res: Res): Record<string, any> => JSON.parse(res.payload) as Record<string, any>;

describe.skipIf(DATABASE_URL === "")("company isolation on the pilot routes", () => {
  let pool: Pool;
  let app: FastifyInstance;
  const tag = randomUUID().slice(0, 6);
  const ids: Record<string, string> = {};
  const cookies: Record<string, string> = {};
  const orgA = randomUUID();
  const orgB = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();

  async function user(name: string, operator = false): Promise<void> {
    ids[name] = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $2, $3, $4)`,
      [ids[name], `${name}-${tag}`, await hashPassword(PASSWORD), operator],
    );
  }

  async function login(name: string): Promise<Res> {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: `${name}-${tag}`, password: PASSWORD },
    });
    const set = res.headers["set-cookie"];
    const raw = Array.isArray(set) ? set[0] : set;
    if (raw !== undefined) cookies[name] = raw.split(";")[0] ?? "";
    return res;
  }

  const as = (name: string) => ({ cookie: cookies[name] ?? "", origin: ORIGIN, host: HOST });
  const get = (name: string, url: string) =>
    app.inject({ method: "GET", url: `/pilot/v1${url}`, headers: as(name) });
  const post = (name: string, url: string, payload: unknown) =>
    app.inject({
      method: "POST",
      url: `/pilot/v1${url}`,
      headers: as(name),
      payload: payload as never,
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    const dataDir = mkdtempSync(join(tmpdir(), "company-isolation-"));
    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool,
        config: {
          enabled: true,
          dataDir,
          webDir: null,
          secureCookies: false,
          allowedOrigins: [ORIGIN],
          sessionTtlHours: 12,
        },
      },
    });
    await app.ready();

    await user("operator", true);
    for (const name of ["admin", "pm", "engineer", "viewer", "joiner", "outsider", "disabled"])
      await user(name);
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $2, lower($2), $3), ($4, $5, lower($5), $6)",
      [orgA, `North-${tag}`, ids["admin"], orgB, `South-${tag}`, ids["outsider"]],
    );
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES
         ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'),
         ($1, $6, 'member'), ($1, $7, 'member'), ($8, $9, 'admin')`,
      [
        orgA,
        ids["admin"],
        ids["pm"],
        ids["engineer"],
        ids["viewer"],
        ids["joiner"],
        ids["disabled"],
        orgB,
        ids["outsider"],
      ],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'Billing', 'billing', $3), ($4, $5, 'Payroll', 'payroll', $6)`,
      [projectA, orgA, ids["admin"], projectB, orgB, ids["outsider"]],
    );
    for (const [name, authority] of [
      ["pm", "pm"],
      ["engineer", "member"],
      ["viewer", "viewer"],
      ["disabled", "member"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, $4, 'backend')`,
        [randomUUID(), projectA, ids[name], authority],
      );
    }
    for (const name of ["operator", "admin", "pm", "engineer", "viewer", "outsider", "disabled"]) {
      expect((await login(name)).statusCode).toBe(200);
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const CONTENT = [
    `/projects/${projectA}/members`,
    `/projects/${projectA}/knowledge`,
    `/projects/${projectA}/notes`,
    `/projects/${projectA}/files`,
    `/projects/${projectA}/activity`,
    `/projects/${projectA}/hierarchy`,
  ];

  test("the operator reads no project content", async () => {
    for (const url of CONTENT) {
      const res = await get("operator", url);
      expect([url, res.statusCode]).toEqual([url, 404]);
    }
  });

  test("a company admin who is not a project member reads no project content", async () => {
    // The member list is what an admin manages (D5); company-members.integration.ts covers it.
    for (const url of CONTENT.filter((u) => !u.endsWith("/members"))) {
      const res = await get("admin", url);
      expect([url, res.statusCode]).toEqual([url, 404]);
    }
  });

  test("another company's admin reads nothing either", async () => {
    for (const url of CONTENT) {
      expect([url, (await get("outsider", url)).statusCode]).toEqual([url, 404]);
    }
  });

  test("project members still read their project, a viewer included", async () => {
    for (const name of ["pm", "engineer", "viewer"]) {
      expect([name, (await get(name, `/projects/${projectA}/members`)).statusCode]).toEqual([
        name,
        200,
      ]);
    }
  });

  test("organizations and projects list only the caller's own", async () => {
    expect(body(await get("operator", "/organizations")).data).toEqual([]);
    expect(body(await get("operator", "/projects")).data).toEqual([]);
    const outsiderOrgs = body(await get("outsider", "/organizations")).data as { id: string }[];
    expect(outsiderOrgs.map((o) => o.id)).toEqual([orgB]);
    const engineerProjects = body(await get("engineer", "/projects")).data as { id: string }[];
    expect(engineerProjects.map((p) => p.id)).toEqual([projectA]);
  });

  test("a company admin creates a project; the operator and a PM cannot", async () => {
    const byAdmin = await post("admin", "/projects", {
      organizationId: orgA,
      name: `Mobile-${tag}`,
    });
    expect(byAdmin.statusCode).toBe(201);
    expect(
      (await post("operator", "/projects", { organizationId: orgA, name: "Nope" })).statusCode,
    ).toBe(404);
    expect((await post("pm", "/projects", { organizationId: orgA, name: "Nope" })).statusCode).toBe(
      403,
    );
    expect(
      (await post("outsider", "/projects", { organizationId: orgA, name: "Nope" })).statusCode,
    ).toBe(404);
  });

  test("the PM adds engineers and viewers; only a company admin adds a PM", async () => {
    const asEngineer = await post("pm", `/projects/${projectA}/members`, {
      userId: ids["joiner"],
      authority: "viewer",
      taskRole: "frontend",
    });
    expect(asEngineer.statusCode, asEngineer.payload).toBe(201);
    const pmByPm = await post("pm", `/projects/${projectA}/members`, {
      userId: ids["admin"],
      authority: "pm",
      taskRole: "lead",
    });
    expect(pmByPm.statusCode).toBe(403);
    const pmByAdmin = await post("admin", `/projects/${projectA}/members`, {
      userId: ids["admin"],
      authority: "pm",
      taskRole: "lead",
    });
    expect(pmByAdmin.statusCode, pmByAdmin.payload).toBe(201);
    const byEngineer = await post("engineer", `/projects/${projectA}/members`, {
      userId: ids["disabled"],
      authority: "viewer",
      taskRole: "x",
    });
    expect(byEngineer.statusCode).toBe(403);
  });

  test("a PM adds only company members; a company admin's addition brings a person into the company", async () => {
    const byPm = await post("pm", `/projects/${projectA}/members`, {
      userId: ids["outsider"],
      authority: "member",
      taskRole: "backend",
    });
    expect(byPm.statusCode).toBe(404);
    const byAdmin = await post("admin", `/projects/${projectA}/members`, {
      userId: ids["outsider"],
      authority: "member",
      taskRole: "backend",
    });
    expect(byAdmin.statusCode, byAdmin.payload).toBe(201);
    const company = await pool.query(
      "SELECT role, added_by FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [orgA, ids["outsider"]],
    );
    expect(company.rows).toEqual([{ role: "member", added_by: ids["admin"] }]);
  });

  test("the operator creates a company with its first admin", async () => {
    const missing = await post("operator", "/organizations", { name: `East-${tag}` });
    expect(missing.statusCode).toBe(400);
    const res = await post("operator", "/organizations", {
      name: `East-${tag}`,
      firstAdminUserId: ids["joiner"],
    });
    expect(res.statusCode, res.payload).toBe(201);
    const org = body(res).data.id as string;
    const admins = await pool.query(
      "SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [org, ids["joiner"]],
    );
    expect(admins.rows).toEqual([{ role: "admin" }]);
    const actions = await pool.query(
      "SELECT action FROM pilot_operator_actions WHERE organization_id = $1",
      [org],
    );
    expect(actions.rows).toEqual([{ action: "company.created" }]);
    expect(
      (await post("admin", "/organizations", { name: "Nope", firstAdminUserId: ids["admin"] }))
        .statusCode,
    ).toBe(403);
  });

  test("a disabled account stops at once: its session and its sign-in are refused", async () => {
    expect((await get("disabled", `/projects/${projectA}/members`)).statusCode).toBe(200);
    await pool.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [ids["disabled"]]);
    expect((await get("disabled", `/projects/${projectA}/members`)).statusCode).toBe(401);
    const again = await login("disabled");
    expect(again.statusCode).toBe(401);
    expect(body(again).error.message).toMatch(/disabled/);
  });
});
