import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/migrate.js";

/**
 * Migration 0015 (company dashboard, docs/company-dashboard/SPEC.md §4): the tenancy, settings,
 * draft and conversation tables exist, `viewer` is a project role, and an existing pilot
 * database is backfilled so every organization creator is a company admin and every project
 * member a company member. The upgrade is exercised from a database migrated to 0014.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const NEW_TABLES = [
  "pilot_company_members",
  "pilot_teams",
  "pilot_team_members",
  "pilot_team_managers",
  "pilot_project_access_requests",
  "pilot_settings",
  "pilot_settings_history",
  "collab_lead_appointments",
  "collab_spec_documents",
  "collab_spec_drafts",
  "pilot_threads",
  "pilot_thread_messages",
  "pilot_thread_reads",
  "pilot_operator_actions",
];

describe.skipIf(DATABASE_URL === "")("migration 0015: companies, teams, settings, drafts", () => {
  let pool: Pool;
  const creator = randomUUID();
  const member = randomUUID();
  const outsider = randomUUID();
  const org = randomUUID();
  const project = randomUUID();

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");

    // An existing pilot database: everything up to 0014 applied, with real rows in it.
    const upTo14 = mkdtempSync(join(tmpdir(), "cc-migrations-0014-"));
    for (const name of readdirSync(MIGRATIONS_DIR).filter((n) => n < "0015")) {
      copyFileSync(join(MIGRATIONS_DIR, name), join(upTo14, name));
    }
    await migrate(pool, upTo14);
    for (const [id, name] of [
      [creator, "creator"],
      [member, "member"],
      [outsider, "outsider"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
         VALUES ($1, $2, $2, $2, 'scrypt$N=16384,r=8,p=1$c2FsdA$aGFzaA')`,
        [id, `${name}-${id.slice(0, 6)}`],
      );
    }
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Northwind', 'northwind', $2)",
      [org, creator],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'Billing', 'billing', $3)`,
      [project, org, creator],
    );
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'member', 'backend')`,
      [randomUUID(), project, member],
    );

    await migrate(pool);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  test("every new table exists", async () => {
    const res = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [NEW_TABLES],
    );
    expect(res.rows.map((r) => r.table_name).toSorted()).toEqual(NEW_TABLES.toSorted());
  });

  test("viewer is a project role and an unknown role is refused", async () => {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'viewer', 'observer')`,
      [randomUUID(), project, outsider],
    );
    await expect(
      pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'owner', 'x')`,
        [randomUUID(), project, creator],
      ),
    ).rejects.toThrow(/pilot_memberships_authority_check/);
  });

  test("users can be disabled", async () => {
    const res = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'pilot_users' AND column_name = 'disabled_at'",
    );
    expect(res.rowCount).toBe(1);
  });

  test("the backfill makes the creator a company admin and each project member a company member", async () => {
    const res = await pool.query<{ user_id: string; role: string }>(
      "SELECT user_id, role FROM pilot_company_members WHERE organization_id = $1 ORDER BY role",
      [org],
    );
    expect(res.rows).toEqual([
      { user_id: creator, role: "admin" },
      { user_id: member, role: "member" },
    ]);
  });

  test("approvals can record their surface and proposals their rejection", async () => {
    const res = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name = 'collab_spec_revisions' AND column_name IN ('approval_surface', 'approval_session_id'))
           OR (table_name = 'collab_spec_proposals' AND column_name IN ('rejected_by', 'rejected_at', 'rejection_reason'))
        ORDER BY table_name, column_name`,
    );
    expect(res.rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      "collab_spec_proposals.rejected_at",
      "collab_spec_proposals.rejected_by",
      "collab_spec_proposals.rejection_reason",
      "collab_spec_revisions.approval_session_id",
      "collab_spec_revisions.approval_surface",
    ]);
  });
});
