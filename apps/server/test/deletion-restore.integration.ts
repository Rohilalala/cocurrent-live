import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import { afterAll, describe, expect, test } from "vitest";
import { runDeletion } from "../src/delete-cli.js";
import { createPool } from "../src/pool.js";
import { companyFixture } from "./support/company-fixture.js";

/**
 * CC-021: what a restore makes of the deletion records. The export and the replay are the real
 * functions of infra/backup.sh, run with psql against this server in place of the one in a Compose
 * stack; the older backup is a copy of the database taken before the changes. The rest of a
 * restore (dump, uploads, opening) is infra/backup-rehearsal.sh's.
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

/** The newest records of the live database, applied to the older copy as `restore` does. */
async function reconcile(older: Pool, records: string): Promise<void> {
  for (const file of readdirSync(records)) rmSync(join(records, file));
  script(DATABASE_URL, `revocations '${records}'`);
  const file = readdirSync(records).find((f) => f.endsWith(".tsv")) ?? "";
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
  script(urlOf(OLDER), `reconcile '${join(records, file)}' ''`);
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
