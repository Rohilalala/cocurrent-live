import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import { afterAll, describe, expect, test } from "vitest";
import { runDeletion } from "../src/delete-cli.js";
import { migrate, readMigrations, MIGRATIONS_DIR } from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Person } from "./support/company-fixture.js";

/**
 * CC-021: what a restore makes of the deletion records. The export and the replay are the real
 * functions of infra/backup.sh, run with psql against this server in place of the one in a Compose
 * stack; the older backup is a copy of the database taken before the changes. The rest of a
 * restore (dump, uploads, opening) is infra/backup-rehearsal.sh's.
 * The second half: roles taken away since the backup are not given back.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const BACKUP = fileURLToPath(new URL("../../../infra/backup.sh", import.meta.url));
const OLDER = "cocurrent_older_backup";

const urlOf = (database: string): string => {
  const url = new URL(DATABASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
};

/** Run `commands` with backup.sh's functions, psql going to `url`. */
function script(url: string, commands: string): string {
  const functions = readFileSync(BACKUP, "utf8").replace(/\ncase "\$\{1:-\}" in\n[\s\S]*$/, "\n");
  const stubs = `
    psql_() { psql "$TARGET" -X -q -v ON_ERROR_STOP=1 "$@"; }
    need_key() { key_hex=$(printf '0%.0s' {1..64}); }`;
  return execFileSync("bash", ["-c", `${functions}\n${stubs}\n${commands}`], {
    env: { ...process.env, TARGET: url, COMPOSE_PROJECT_NAME: "t", COMPOSE_FILE: "unused" },
    encoding: "utf8",
  });
}

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: urlOf("postgres") });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const connect = (url: string): Pool => {
  const pool = createPool(url);
  if (pool === null) throw new Error("no database");
  return pool;
};

/** The newest records of the live database, as `revocations` exports them into `records`. */
function exportRecords(records: string): string {
  for (const file of readdirSync(records)) rmSync(join(records, file));
  script(DATABASE_URL, `revocations '${records}'`);
  return join(records, readdirSync(records).find((f) => f.endsWith(".tsv")) ?? "");
}

/**
 * The newest records of the live database, applied to the older copy as `restore` does; `edit`
 * changes the file first. Returns what reconcile prints.
 */
async function reconcile(
  older: Pool,
  records: string,
  edit: (text: string) => string = (text) => text,
): Promise<string> {
  const file = exportRecords(records);
  writeFileSync(file, edit(readFileSync(file, "utf8")));
  // A restored database has the schema every database starts with; the fixture's, dropped and
  // made again, lacks its public grant, without which reconcile's own role sees no table.
  await older.query("GRANT USAGE ON SCHEMA public TO PUBLIC");
  // What `restore` puts on a copy before it loads it, and `reconcile` takes off.
  await older.query(`
        CREATE SCHEMA cocurrent_restore;
        CREATE FUNCTION cocurrent_restore.noop() RETURNS event_trigger LANGUAGE plpgsql
          AS $$ BEGIN END $$;
        CREATE EVENT TRIGGER cocurrent_unreconciled_restore ON ddl_command_start
          WHEN TAG IN ('CREATE VIEW') EXECUTE FUNCTION cocurrent_restore.noop()`);
  return script(urlOf(OLDER), `reconcile '${file}' ''`);
}

const ledger = async (pool: Pool) =>
  (
    await pool.query(
      `SELECT marked_at, undone_at IS NULL AS standing FROM cocurrent_deletions
        ORDER BY marked_at, standing`,
    )
  ).rows;

describe.skipIf(DATABASE_URL === "")("a restore of an older backup", () => {
  const records = DATABASE_URL === "" ? "" : mkdtempSync(join(tmpdir(), "cc021-records-"));

  afterAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    rmSync(records, { recursive: true, force: true });
  });

  test.each([
    ["disabled by an operator after the backup, then marked: still disabled", true],
    ["enabled when marked: enabled again", false],
  ])(
    "%s",
    async (_, operatorDisables) => {
      let live = connect(DATABASE_URL);
      const fx = await companyFixture(live);
      const user = fx.ids.engineer;
      await fx.close();
      await live.end();
      // The backup: the person is enabled and nothing is marked.
      await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
      await admin(`CREATE DATABASE ${OLDER} TEMPLATE "${new URL(DATABASE_URL).pathname.slice(1)}"`);

      live = connect(DATABASE_URL);
      const older = connect(urlOf(OLDER));
      try {
        if (operatorDisables) {
          await live.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [user]);
        }
        const run = { kind: "person", id: user, apply: true, dataDir: fx.dataDir } as const;
        await runDeletion(live, { ...run, action: "mark" });
        await reconcile(older, records);

        const row = (pool: Pool) =>
          pool.query(
            `SELECT d.disabled_by_mark, d.marked_at, u.disabled_at IS NOT NULL AS disabled
             FROM cocurrent_deletions d JOIN pilot_users u ON u.id = d.subject_id
            WHERE d.subject_id = $1`,
            [user],
          );
        expect((await row(older)).rows).toEqual((await row(live)).rows);

        await runDeletion(older, { ...run, action: "undo" });
        const after = await older.query("SELECT disabled_at FROM pilot_users WHERE id = $1", [
          user,
        ]);
        expect(after.rows[0].disabled_at !== null).toBe(operatorDisables);
      } finally {
        await older.end();
        await live.end();
      }
    },
    60_000,
  );

  test("a project marked and purged after the backup: hidden at once, purged by the replay", async () => {
    let live = connect(DATABASE_URL);
    const fx = await companyFixture(live);
    await fx.close();
    await live.end();
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${OLDER} TEMPLATE "${new URL(DATABASE_URL).pathname.slice(1)}"`);

    live = connect(DATABASE_URL);
    const older = connect(urlOf(OLDER));
    try {
      const run = { kind: "project", id: fx.billing, apply: true, dataDir: fx.dataDir } as const;
      await runDeletion(live, { ...run, action: "mark" });
      await live.query("UPDATE cocurrent_deletions SET marked_at = now() - interval '31 days'");
      await runDeletion(live, { ...run, action: "purge" });
      await reconcile(older, records);

      const n = async (sql: string) =>
        Number((await older.query<{ n: string }>(sql, [fx.billing])).rows[0]?.n);
      const revisions =
        "SELECT count(*) AS n FROM collab_spec_revisions WHERE pilot_project_id = $1";
      expect(await n("SELECT count(*) AS n FROM pilot_projects WHERE id = $1")).toBe(0);
      expect(await n(revisions)).toBe(1);
      expect(
        await n("SELECT count(*) AS n FROM cocurrent_deletions WHERE subject_id = $1 AND replay"),
      ).toBe(1);
      await runDeletion(older, { action: "replay", apply: true, dataDir: fx.dataDir });
      expect(await n(revisions)).toBe(0);
    } finally {
      await older.end();
      await live.end();
    }
  }, 60_000);

  test("an undo of an earlier mark leaves a later one standing", async () => {
    let live = connect(DATABASE_URL);
    const fx = await companyFixture(live);
    await fx.close();
    const run = { kind: "project", id: fx.billing, apply: true, dataDir: fx.dataDir } as const;
    for (const action of ["mark", "undo", "mark"] as const) {
      await runDeletion(live, { ...run, action });
    }
    await live.end();
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${OLDER} TEMPLATE "${new URL(DATABASE_URL).pathname.slice(1)}"`);

    live = connect(DATABASE_URL);
    const older = connect(urlOf(OLDER));
    try {
      await reconcile(older, records);
      expect(await ledger(older)).toEqual(await ledger(live));
    } finally {
      await older.end();
      await live.end();
    }
  }, 60_000);
});

const idOf = (fx: CompanyFixture, key: string): string =>
  (fx.ids as Record<string, string>)[key] ?? (fx as unknown as Record<string, string>)[key] ?? "";

const companyRole = async (pool: Pool, fx: CompanyFixture, who: Person) =>
  (
    await pool.query(
      "SELECT role FROM pilot_company_member_records WHERE organization_id = $1 AND user_id = $2",
      [fx.north, fx.ids[who]],
    )
  ).rows[0]?.role as string;
const membership = async (pool: Pool, fx: CompanyFixture, who: Person) =>
  (
    await pool.query<{ id: string; authority: string; generation: number }>(
      `SELECT id, authority, generation::int FROM pilot_membership_records
        WHERE project_id = $1 AND user_id = $2`,
      [fx.billing, fx.ids[who]],
    )
  ).rows[0]!;
const operator = async (pool: Pool, fx: CompanyFixture, who: Person) =>
  (await pool.query("SELECT is_product_admin FROM pilot_users WHERE id = $1", [fx.ids[who]]))
    .rows[0]?.is_product_admin as boolean;
const setCompany = (pool: Pool, fx: CompanyFixture, who: Person, role: string) =>
  pool.query(
    `UPDATE pilot_company_member_records SET role = $3
      WHERE organization_id = $1 AND user_id = $2`,
    [fx.north, fx.ids[who], role],
  );
const setProject = (pool: Pool, fx: CompanyFixture, who: Person, authority: string) =>
  pool.query(
    "UPDATE pilot_membership_records SET authority = $3 WHERE project_id = $1 AND user_id = $2",
    [fx.billing, fx.ids[who], authority],
  );

/** Records as an older backup.sh wrote them: no role lines. */
const roleless = (text: string): string =>
  text.replace(/^(roles_recorded|operator|company_admin|project_(pm|member|viewer))\t.*\n/gm, "");

describe.skipIf(DATABASE_URL === "")("roles after a restore of an older backup", () => {
  const records = DATABASE_URL === "" ? "" : mkdtempSync(join(tmpdir(), "roles-records-"));

  afterAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    rmSync(records, { recursive: true, force: true });
  });

  /** A backup of the fixture after `before`; `run` gets the live database and the copy. */
  async function backedUp(
    before: string[],
    run: (live: Pool, older: Pool, fx: CompanyFixture) => Promise<void>,
  ): Promise<void> {
    let live = connect(DATABASE_URL);
    const fx = await companyFixture(live);
    await fx.close();
    for (const sql of before)
      await live.query(sql.replace(/:(\w+)/g, (_, k) => `'${idOf(fx, k)}'`));
    await live.end();
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${OLDER} TEMPLATE "${new URL(DATABASE_URL).pathname.slice(1)}"`);
    live = connect(DATABASE_URL);
    const older = connect(urlOf(OLDER));
    try {
      await run(live, older, fx);
    } finally {
      await older.end();
      await live.end();
    }
  }

  /** Two company admins and two Billing PMs (pm and viewer) besides what is demoted. */
  const SECOND_HOLDERS = [
    `UPDATE pilot_company_member_records SET role = 'admin'
      WHERE organization_id = :north AND user_id = :engineer`,
    `UPDATE pilot_membership_records SET authority = 'pm'
      WHERE project_id = :billing AND user_id IN (:approver, :viewer)`,
  ];

  test("a demoted admin and PM, a PM made a viewer and a removed operator flag stay so", async () => {
    await backedUp(SECOND_HOLDERS, async (live, older, fx) => {
      await setCompany(live, fx, "admin", "member");
      await setProject(live, fx, "pm", "member");
      await setProject(live, fx, "approver", "viewer");
      await live.query("UPDATE pilot_users SET is_product_admin = false WHERE id = $1", [
        fx.ids.operator,
      ]);
      const before = await membership(older, fx, "pm");

      const out = await reconcile(older, records);

      expect(await companyRole(older, fx, "admin")).toBe("member");
      expect(await companyRole(older, fx, "engineer")).toBe("admin");
      expect(await membership(older, fx, "pm")).toMatchObject({
        authority: "member",
        generation: before.generation + 1,
      });
      expect((await membership(older, fx, "approver")).authority).toBe("viewer");
      expect((await membership(older, fx, "viewer")).authority).toBe("pm");
      expect(await operator(older, fx, "operator")).toBe(false);
      expect(out).toContain("company admins lowered to member: 1\n");
      expect(out).toContain("project roles lowered: 2\n");
      expect(out).toContain("operator flags removed: 1\n");
      expect(out).toContain("promotions since the backup left as they were: 0\n");
      expect(out).not.toContain("NO usable");
    });
  }, 60_000);

  test("a promotion since is not given: counted by id, and a company or project left without is named", async () => {
    await backedUp([], async (live, older, fx) => {
      // The admin and the PM hand over to the engineer, who also becomes an operator.
      await setCompany(live, fx, "engineer", "admin");
      await setCompany(live, fx, "admin", "member");
      await setProject(live, fx, "engineer", "pm");
      await setProject(live, fx, "pm", "member");
      await live.query("UPDATE pilot_users SET is_product_admin = true WHERE id = $1", [
        fx.ids.engineer,
      ]);

      const out = await reconcile(older, records);

      expect(await companyRole(older, fx, "engineer")).toBe("member");
      expect((await membership(older, fx, "engineer")).authority).toBe("member");
      expect(await operator(older, fx, "engineer")).toBe(false);
      const { north, billing, ids } = fx;
      for (const line of [
        `company ${north} user ${ids.engineer}: admin`,
        `project ${billing} user ${ids.engineer}: pm`,
        `operator flag user ${ids.engineer}`,
      ]) {
        expect(out).toContain(`promoted since the backup, NOT raised: ${line}\n`);
      }
      expect(out).toContain("promotions since the backup left as they were: 3\n");
      expect(out.match(/.*NO usable.*/g)).toEqual([
        `company with NO usable admin, nobody raised: ${north}`,
        `project with NO usable PM, nobody raised: ${billing}`,
      ]);
    });
  }, 60_000);

  test("an admin or PM who cannot sign in does not count as usable", async () => {
    await backedUp([], async (live, older, fx) => {
      await live.query("UPDATE pilot_users SET disabled_at = now() WHERE id IN ($1, $2)", [
        fx.ids.admin,
        fx.ids.pm,
      ]);
      const out = await reconcile(older, records);
      expect(out).toContain(`company with NO usable admin, nobody raised: ${fx.north}\n`);
      expect(out).toContain(`project with NO usable PM, nobody raised: ${fx.billing}\n`);
    });
  }, 60_000);

  test("records without role lines change no role and are reported as unchecked", async () => {
    await backedUp([], async (live, older, fx) => {
      await setCompany(live, fx, "admin", "member");
      await setProject(live, fx, "pm", "member");
      const unchecked = () =>
        script(DATABASE_URL, `if unchecked_roles '${join(records, "copy")}' 2>&1; then :; fi`);

      copyFileSync(exportRecords(records), join(records, "copy"));
      expect(unchecked()).toBe("");
      writeFileSync(join(records, "copy"), roleless(readFileSync(join(records, "copy"), "utf8")));
      expect(unchecked()).toContain("WARNING: ROLES COULD NOT BE CHECKED");

      const out = await reconcile(older, records, roleless);
      expect(out).not.toContain("lowered");
      expect(await companyRole(older, fx, "admin")).toBe("admin");
      expect((await membership(older, fx, "pm")).authority).toBe("pm");
      expect(await operator(older, fx, "operator")).toBe(true);
    });
  }, 60_000);

  test("the roles of a project hidden since the backup are lowered too", async () => {
    await backedUp([], async (live, older, fx) => {
      await setProject(live, fx, "pm", "member");
      const run = { kind: "project", id: fx.billing, apply: true, dataDir: fx.dataDir } as const;
      await runDeletion(live, { ...run, action: "mark" });
      await reconcile(older, records);
      expect((await membership(older, fx, "pm")).authority).toBe("member");
    });
  }, 60_000);

  test("a role line of any other shape refuses the whole file", async () => {
    await backedUp([], async (_live, _older, fx) => {
      const file = exportRecords(records);
      const good = readFileSync(file, "utf8");
      const valid = (line: string) => {
        writeFileSync(file, good + line);
        return script(DATABASE_URL, `if valid_records '${file}'; then echo yes; else echo no; fi`);
      };
      const id = fx.ids.admin;
      expect(valid("")).toBe("yes\n");
      for (const line of [
        `company_admin\t${id}\t2026-01-01T00:00:00.000000Z`,
        `company_admin\t${id}`,
        `company_owner\t${id}\t${id}`,
        `project_admin\t${id}\t${id}`,
        `operator\t${id}\ttrue`,
        `operator\t${id}\t${id}; UPDATE pilot_users SET is_product_admin = true`,
        `roles_recorded\t0\t0`,
      ]) {
        expect([line, valid(`${line}\n`)]).toEqual([line, "no\n"]);
      }
    });
  }, 60_000);

  test("a stack from before migration 0022 records and lowers roles under the plain names", async () => {
    const old = mkdtempSync(join(tmpdir(), "roles-migrations-"));
    for (const file of readMigrations().filter((m) => m.version < "0022")) {
      copyFileSync(join(MIGRATIONS_DIR, file.filename), join(old, file.filename));
    }
    const [user, org, project, member] = [1, 2, 3, 4].map(
      (n) => `00000000-0000-4000-8000-00000000000${String(n)}`,
    );
    let live = connect(DATABASE_URL);
    await live.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await migrate(live, old);
    await live.query(`
      INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
        VALUES ('${user}', 'u', 'u', 'U', 'scrypt$none');
      INSERT INTO pilot_organizations (id, name, name_key, created_by)
        VALUES ('${org}', 'O', 'o', '${user}');
      INSERT INTO pilot_company_members (organization_id, user_id, role)
        VALUES ('${org}', '${user}', 'admin');
      INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
        VALUES ('${project}', '${org}', 'P', 'p', '${user}');
      INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
        VALUES ('${member}', '${project}', '${user}', 'pm', 'lead')`);
    await live.end();
    await admin(`DROP DATABASE IF EXISTS ${OLDER} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${OLDER} TEMPLATE "${new URL(DATABASE_URL).pathname.slice(1)}"`);
    live = connect(DATABASE_URL);
    const older = connect(urlOf(OLDER));
    try {
      await live.query(`UPDATE pilot_company_members SET role = 'member';
                        UPDATE pilot_membership_records SET authority = 'viewer'`);
      const out = await reconcile(older, records);
      const roles = await older.query(
        "SELECT role, authority FROM pilot_company_members, pilot_memberships",
      );
      expect(roles.rows).toEqual([{ role: "member", authority: "viewer" }]);
      expect(out).toContain(`company with NO usable admin, nobody raised: ${org}\n`);
    } finally {
      await older.end();
      await live.end();
      rmSync(old, { recursive: true, force: true });
    }
  }, 60_000);
});
