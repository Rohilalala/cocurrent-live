import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { exportData, type ExportOptions } from "../src/export-cli.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Person } from "./support/company-fixture.js";

/**
 * CC-021: audit records are append-only (migration 0021), company and team changes leave one in
 * the same transaction, a company's admins alone read them, and a person export is recorded where
 * no colleague reads.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

/** Every audit table and a column an UPDATE can name. */
const AUDIT: readonly (readonly [table: string, column: string])[] = [
  ["pilot_activity", "action"],
  ["pilot_operator_actions", "action"],
  ["pilot_settings_history", "after"],
  ["collab_lead_appointments", "reason"],
  ["pilot_proposal_reviews", "decision"],
  ["pilot_company_history", "action"],
];

const at = (id: string, name: string) => ({ team_id: id, team_name: name });

describe.skipIf(DATABASE_URL === "")("audit records", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let root: string;

  /** The records written since the last call, oldest first. */
  const seen = new Set<string>();
  const written = async () => {
    const res = await pool.query<Record<string, string | null>>(
      "SELECT * FROM pilot_company_history ORDER BY created_at, action, id",
    );
    const fresh = res.rows.filter((r) => !seen.has(r.id as string));
    for (const r of fresh) seen.add(r.id as string);
    return fresh.map((r) =>
      Object.fromEntries(
        Object.entries(r).filter(([k, v]) => v !== null && !["id", "created_at"].includes(k)),
      ),
    );
  };

  const by = (who: Person, action: string, more: Record<string, unknown> = {}) => ({
    organization_id: fx.north,
    actor_user_id: fx.ids[who],
    action,
    ...more,
  });

  const ok = async (
    who: Person,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
  ) => {
    const res = await fx.send(who, method, url, body);
    expect(res.status, `${method} ${url} ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json.data as Record<string, any>;
  };

  const c = () => `/companies/${fx.north}`;
  const team = async (name: string, parentId: string | null = null) =>
    (await ok("admin", "POST", `${c()}/teams`, { name, parentId })).id as string;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    root = mkdtempSync(join(tmpdir(), "cc021-audit-"));
  }, 60_000);

  afterAll(async () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await fx?.close();
    await pool?.end();
  });

  test("every change to a company's people and teams is recorded once, and a no-op not at all", async () => {
    const { viewer, engineer, pm, operator } = fx.ids;

    // Company membership and role.
    await ok("admin", "DELETE", `${c()}/members/${viewer}`);
    expect(await written()).toEqual([
      by("admin", "member.removed", { target_user_id: viewer, old_role: "member" }),
    ]);
    const username = (
      await pool.query<{ u: string }>("SELECT username AS u FROM pilot_users WHERE id = $1", [
        viewer,
      ])
    ).rows[0]!.u;
    await ok("admin", "POST", `${c()}/members`, { username, role: "member" });
    expect(await written()).toEqual([
      by("admin", "member.added", { target_user_id: viewer, new_role: "member" }),
    ]);
    expect(
      (await fx.send("admin", "POST", `${c()}/members`, { username, role: "admin" })).status,
    ).toBe(409);
    await ok("admin", "PATCH", `${c()}/members/${viewer}`, { role: "admin" });
    expect(await written()).toEqual([
      by("admin", "member.role_changed", {
        target_user_id: viewer,
        old_role: "member",
        new_role: "admin",
      }),
    ]);
    await ok("admin", "PATCH", `${c()}/members/${viewer}`, { role: "admin" });
    await ok("admin", "PATCH", `${c()}/members/${viewer}`, { role: "member" });
    expect(await written()).toHaveLength(1);

    // An admin adding an outside account to a project adds them to the company, once.
    const add = { userId: operator, authority: "viewer", taskRole: "observer" };
    await ok("admin", "POST", `/projects/${fx.billing}/members`, add);
    expect(await written()).toEqual([
      by("admin", "member.added", { target_user_id: operator, new_role: "member" }),
    ]);
    await ok("admin", "POST", `/projects/${fx.mobile}/members`, add);
    expect(await written()).toEqual([]);

    // Teams.
    const platform = await team("Platform");
    const web = await team("Web");
    expect(await written()).toEqual([
      by("admin", "team.created", { team_id: platform, team_name: "Platform" }),
      by("admin", "team.created", { team_id: web, team_name: "Web" }),
    ]);
    await ok("admin", "PATCH", `${c()}/teams/${web}`, { name: "Web", position: 5 });
    expect(await written()).toEqual([]);
    await ok("admin", "PATCH", `${c()}/teams/${web}`, { name: "Frontend" });
    expect(await written()).toEqual([
      by("admin", "team.renamed", { ...at(web, "Frontend"), old_team_name: "Web" }),
    ]);
    await ok("admin", "PATCH", `${c()}/teams/${web}`, { parentId: platform });
    expect(await written()).toEqual([by("admin", "team.moved", at(web, "Frontend"))]);

    // People in teams.
    const place = (userId: string, teamId: string | null, position?: number) =>
      ok("admin", "PUT", `${c()}/people/${userId}/team`, { teamId, position });
    await place(engineer, platform);
    expect(await written()).toEqual([
      by("admin", "team.member_added", { ...at(platform, "Platform"), target_user_id: engineer }),
    ]);
    await place(engineer, platform, 3);
    await place(pm, null);
    expect(await written()).toEqual([]);
    await place(engineer, web);
    expect((await written()).map((r) => [r.action, r.team_name])).toEqual(
      expect.arrayContaining([
        ["team.member_removed", "Platform"],
        ["team.member_added", "Frontend"],
      ]),
    );

    // Managers.
    const manager = `${c()}/teams/${web}/managers/${pm}`;
    await ok("admin", "PUT", manager);
    await ok("admin", "PUT", manager);
    expect(await written()).toEqual([
      by("admin", "team.manager_added", { ...at(web, "Frontend"), target_user_id: pm }),
    ]);
    await ok("admin", "DELETE", manager);
    await ok("admin", "DELETE", manager);
    expect(await written()).toEqual([
      by("admin", "team.manager_removed", { ...at(web, "Frontend"), target_user_id: pm }),
    ]);

    // A manager is the actor of what they do.
    await ok("admin", "PUT", manager);
    const inner = (await ok("pm", "POST", `${c()}/teams`, { name: "Inner", parentId: web })).id;
    expect(await written()).toEqual([
      by("admin", "team.manager_added", { ...at(web, "Frontend"), target_user_id: pm }),
      by("pm", "team.created", at(inner, "Inner")),
    ]);

    // Removing a team records the places that end with it.
    await ok("admin", "DELETE", `${c()}/teams/${inner}`);
    await ok("admin", "DELETE", `${c()}/teams/${web}`);
    expect((await written()).map((r) => [r.action, r.team_name, r.target_user_id])).toEqual(
      expect.arrayContaining([
        ["team.removed", "Inner", undefined],
        ["team.member_removed", "Frontend", engineer],
        ["team.manager_removed", "Frontend", pm],
        ["team.removed", "Frontend", undefined],
      ]),
    );
    expect(seen.size).toBeGreaterThan(0);

    // So does removing a person from the company.
    await place(engineer, platform);
    await ok("admin", "PUT", `${c()}/teams/${platform}/managers/${engineer}`);
    await written();
    await ok("admin", "DELETE", `${c()}/members/${engineer}`);
    const gone = await written();
    expect(gone).toHaveLength(3);
    expect(gone).toEqual(
      expect.arrayContaining([
        by("admin", "team.manager_removed", {
          ...at(platform, "Platform"),
          target_user_id: engineer,
        }),
        by("admin", "team.member_removed", {
          ...at(platform, "Platform"),
          target_user_id: engineer,
        }),
        by("admin", "member.removed", { target_user_id: engineer, old_role: "member" }),
      ]),
    );
  });

  test("a change and its record happen together or not at all", async () => {
    const snapshot = async () =>
      (
        await pool.query(
          `SELECT (SELECT json_agg(m ORDER BY user_id) FROM pilot_company_members m) AS members,
                  (SELECT json_agg(t ORDER BY id) FROM pilot_teams t) AS teams,
                  (SELECT json_agg(x ORDER BY team_id, user_id) FROM pilot_team_members x) AS places,
                  (SELECT json_agg(g ORDER BY team_id, user_id) FROM pilot_team_managers g) AS managers,
                  (SELECT count(*) FROM pilot_company_history) AS records`,
        )
      ).rows[0];
    const t = await team("Atomic");
    await ok("admin", "PUT", `${c()}/people/${fx.ids.approver}/team`, { teamId: t });
    await ok("admin", "PUT", `${c()}/teams/${t}/managers/${fx.ids.approver}`);
    const username = (
      await pool.query<{ u: string }>("SELECT username AS u FROM pilot_users WHERE id = $1", [
        fx.ids.outsider,
      ])
    ).rows[0]!.u;
    const changes: readonly (readonly ["POST" | "PUT" | "PATCH" | "DELETE", string, unknown?])[] = [
      ["POST", `${c()}/members`, { username, role: "member" }],
      [
        "POST",
        `/projects/${fx.billing}/members`,
        { userId: fx.ids.outsider, authority: "viewer", taskRole: "x" },
      ],
      ["PATCH", `${c()}/members/${fx.ids.pm}`, { role: "admin" }],
      ["DELETE", `${c()}/members/${fx.ids.approver}`],
      ["POST", `${c()}/teams`, { name: "Never" }],
      ["PATCH", `${c()}/teams/${t}`, { name: "Renamed" }],
      ["PUT", `${c()}/people/${fx.ids.pm}/team`, { teamId: t }],
      ["PUT", `${c()}/teams/${t}/managers/${fx.ids.pm}`],
      ["DELETE", `${c()}/teams/${t}/managers/${fx.ids.approver}`],
      ["DELETE", `${c()}/teams/${t}`],
    ];
    const before = await snapshot();

    // The record cannot be written: the change does not happen.
    await pool.query(
      "ALTER TABLE pilot_company_history ADD CONSTRAINT test_refuse CHECK (false) NOT VALID",
    );
    try {
      for (const [method, url, body] of changes) {
        const res = await fx.send("admin", method, url, body);
        expect([method, url, res.status]).toEqual([method, url, 500]);
        expect(await snapshot(), `${method} ${url}`).toEqual(before);
      }
    } finally {
      await pool.query("ALTER TABLE pilot_company_history DROP CONSTRAINT test_refuse");
    }

    // The change fails at COMMIT: no record stays.
    await pool.query(`
      CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'test refuses the change'; END; $$`);
    for (const table of [
      "pilot_company_member_records",
      "pilot_teams",
      "pilot_team_members",
      "pilot_team_managers",
    ]) {
      await pool.query(`CREATE CONSTRAINT TRIGGER test_refuse AFTER INSERT OR UPDATE OR DELETE
        ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_refuse()`);
    }
    try {
      for (const [method, url, body] of changes) {
        const res = await fx.send("admin", method, url, body);
        expect([method, url, res.status]).toEqual([method, url, 500]);
        expect(await snapshot(), `${method} ${url}`).toEqual(before);
      }
    } finally {
      await pool.query("DROP FUNCTION test_refuse() CASCADE");
    }
  });

  test("a company's admins read the records; its members and other companies do not", async () => {
    const url = `${c()}/operator-actions`;
    await ok("operator", "POST", `/operator/users/${fx.ids.viewer}/sign-out`);
    const res = await fx.get("admin", url);
    const actions = res.json.data.actions as Record<string, any>[];
    expect(actions[0]).toMatchObject({ action: "sessions.revoked" });
    expect(actions[0]).not.toHaveProperty("team");
    expect(actions.find((a) => a.action === "team.renamed")).toMatchObject({
      actor: { id: fx.ids.admin },
      target: null,
      team: "Frontend",
      previousTeam: "Web",
    });
    expect(actions.find((a) => a.action === "member.role_changed")).toMatchObject({
      target: { id: fx.ids.viewer },
    });
    for (const who of ["pm", "approver", "twoCo"] as const) {
      expect([who, (await fx.get(who, url)).status]).toEqual([who, 403]);
    }
    expect((await fx.get("outsider", url)).status).toBe(404);
    const south = await fx.get("outsider", `/companies/${fx.south}/operator-actions`);
    expect(south.json.data.actions).toEqual([]);
  });

  test("a person export is recorded for operators only, and exports keep their scope", async () => {
    const run = async (kind: ExportOptions["kind"], id: string, name: string) => {
      const out = join(root, name);
      const manifest = await exportData(pool, { kind, id, out, dataDir: fx.dataDir });
      const rows = (table: string) =>
        readFileSync(join(out, `tables/${table}.jsonl`), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, any>);
      return { manifest, rows };
    };
    const count = async (sql: string) => (await pool.query<{ n: number }>(sql)).rows[0]!.n;
    const activity = "SELECT count(*)::int AS n FROM pilot_activity";
    const before = await count(activity);

    await run("person", fx.ids.pm, "first");
    expect(await count(activity)).toBe(before);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM pilot_operator_actions
          WHERE action = 'person.exported' AND organization_id IS NULL`,
      ),
    ).toBe(1);
    const seenByAdmin = await fx.get("admin", `${c()}/operator-actions`);
    expect(JSON.stringify(seenByAdmin.json)).not.toContain("person.exported");

    // A person export: what that person did, not what was done to them.
    const mine = await run("person", fx.ids.pm, "person");
    const did = mine.rows("pilot_company_history");
    expect(did.map((r) => r.actor_user_id)).toEqual(did.map(() => fx.ids.pm));
    expect(did.map((r) => r.action)).toEqual(["team.created"]);

    const company = await run("company", fx.north, "company");
    expect(company.rows("pilot_company_history")).toHaveLength(
      await count(
        `SELECT count(*)::int AS n FROM pilot_company_history WHERE organization_id = '${fx.north}'`,
      ),
    );
    expect(company.rows("pilot_operator_actions").map((r) => r.action)).not.toContain(
      "person.exported",
    );
    const project = await run("project", fx.billing, "project");
    expect(project.rows("pilot_company_history")).toEqual([]);
  });

  test("UPDATE, DELETE and TRUNCATE are refused on every audit table", async () => {
    await seedAudit(pool, fx);
    for (const [table, column] of AUDIT) {
      const n = async () =>
        (await pool.query(`SELECT md5(x::text) AS h FROM ${table} x ORDER BY 1`)).rows;
      const rows = await n();
      expect(rows.length, table).toBeGreaterThan(0);
      for (const [op, sql] of [
        ["UPDATE", `UPDATE ${table} SET ${column} = ${column}`],
        ["DELETE", `DELETE FROM ${table}`],
        ["TRUNCATE", `TRUNCATE ${table}`],
      ] as const) {
        await expect(pool.query(sql), sql).rejects.toThrow(
          `${op} on ${table} refused: audit records are append-only`,
        );
      }
      expect(await n(), table).toEqual(rows);
    }
  });

  test("the way through lasts one transaction, must be asked for, and never allows TRUNCATE", async () => {
    const client = await pool.connect();
    try {
      for (const [table, column] of AUDIT) {
        const update = `UPDATE ${table} SET ${column} = ${column}`;
        await client.query("BEGIN");
        await client.query("SELECT cocurrent_allow_audit_purge()");
        expect((await client.query(update)).rowCount).toBeGreaterThan(0);
        expect((await client.query(`DELETE FROM ${table}`)).rowCount).toBeGreaterThan(0);
        await client.query("ROLLBACK");
        await expect(client.query(update)).rejects.toThrow("append-only");

        await client.query("BEGIN");
        await client.query("SELECT cocurrent_allow_audit_purge()");
        await expect(client.query(`TRUNCATE ${table}`)).rejects.toThrow("append-only");
        await client.query("ROLLBACK");
      }
      const update = "UPDATE pilot_activity SET action = action";
      // Committed, asked for outside a transaction, or set for the whole session: all refused.
      await client.query("BEGIN");
      await client.query("SELECT cocurrent_allow_audit_purge()");
      await client.query("COMMIT");
      await expect(client.query(update)).rejects.toThrow("append-only");
      await client.query("SELECT cocurrent_allow_audit_purge()");
      await expect(client.query(update)).rejects.toThrow("append-only");
      for (const value of ["on", "true"]) {
        await client.query(`SET cocurrent.audit_purge = '${value}'`);
        await expect(client.query(update)).rejects.toThrow("append-only");
      }
      await client.query("RESET cocurrent.audit_purge");
    } finally {
      client.release();
    }
  });
});

/** One row in every audit table that the tests above did not already fill. */
async function seedAudit(pool: Pool, fx: CompanyFixture): Promise<void> {
  const { pm, admin } = fx.ids;
  await pool.query(
    `INSERT INTO pilot_activity (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref)
     VALUES (gen_random_uuid(), $1, 'test', 'user', $2, 'test', 'test')`,
    [fx.billing, pm],
  );
  await pool.query(
    `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
     VALUES (gen_random_uuid(), 'company', $1, '{}', '{}', $2)`,
    [fx.north, admin],
  );
  await pool.query(
    `INSERT INTO collab_lead_appointments (id, pilot_project_id, lead_user_id, appointed_by, reason)
     VALUES (gen_random_uuid(), $1, $2, $3, 'appointed')`,
    [fx.billing, pm, admin],
  );
  const proposal = await pool.query<{ id: string }>(
    `INSERT INTO pilot_proposals (id, project_id, state, title, requested_change, rationale,
            affected_source_refs, unresolved_questions, author_id, author_member_id,
            author_task_role, submitted_via, base_context_revision)
     SELECT gen_random_uuid(), m.project_id, 'pending', 't', 'c', 'r', '{}', '{}', m.user_id, m.id,
            'lead', 'user', 1
       FROM pilot_memberships m WHERE m.project_id = $1 AND m.user_id = $2
     RETURNING id`,
    [fx.billing, pm],
  );
  await pool.query(
    `INSERT INTO pilot_proposal_reviews (id, proposal_id, reviewer_id, reviewer_authority, decision,
                                         reviewed_against_context_revision)
     VALUES (gen_random_uuid(), $1, $2, 'pm', 'accept', 1)`,
    [proposal.rows[0]!.id, pm],
  );
}
