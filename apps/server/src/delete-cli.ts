/**
 * Operator deletion of a project, a company or a person, with 30 days to undo (CC-021). The server
 * itself deletes nothing.
 *
 *   COCURRENT_DATABASE_URL=… COCURRENT_PILOT_DATA_DIR=/abs/dir \
 *     node apps/server/dist/delete-cli.js (mark|undo|purge) (--project|--company|--person) <id> [--apply]
 *     node apps/server/dist/delete-cli.js replay [--apply]
 *
 * Without `--apply` it prints what would happen and changes nothing.
 *
 * mark   hides it from everyone at once (the views of migration 0022) and stops its devices; a
 *        person's account is disabled. Sessions that only served it are signed out.
 * undo   within 30 days: everything as it was, except sign-in sessions.
 * purge  after 30 days: a project's or company's rows (data-map.ts) and files are removed, audit
 *        rows stay without content; a person loses name, sign-in data and device names, and what
 *        they wrote stays. Rows are committed before files are removed, so run a stopped purge again.
 * replay runs again the purges a restored backup needs (infra/backup.sh), and removes any file a
 *        stopped purge left.
 *
 * Output is ids and counts. Exit 0 done, 1 refused or failed, 2 usage.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import { clearApproverIfHeldBy } from "./company/approver.js";
import { removeMembership } from "./company/members.js";
import { DATA_MAP, PURGE_KEEPS, UNMAPPED_TABLES } from "./data-map.js";
import { removeUnnamed } from "./expire-cli.js";
import { checkRoomStores, idSetList } from "./export-cli.js";
import { createPool, rollback } from "./pool.js";

export type DeletionKind = "project" | "company" | "person";
export type DeletionAction = "mark" | "undo" | "purge" | "replay";

export interface DeletionOptions {
  readonly action: DeletionAction;
  /** Absent only for replay. */
  readonly kind?: DeletionKind;
  readonly id?: string;
  readonly apply: boolean;
  /** COCURRENT_PILOT_DATA_DIR. */
  readonly dataDir: string;
  /** For tests: "rows" once a purge's rows are committed and no file is touched yet. */
  readonly step?: (stage: "rows", id: string) => Promise<void> | void;
}

export interface DeletionReport {
  readonly action: DeletionAction;
  readonly kind?: DeletionKind;
  readonly id?: string;
  readonly applied: boolean;
  /** What this changes, or with `applied: false` would change. */
  readonly counts: Record<string, number>;
  /** ISO time from which a purge is allowed (mark, undo). */
  readonly purgeableFrom?: string;
}

/** Why nothing was done. The message holds ids and counts only. */
export class Refusal extends Error {}

/** Fixed for now: how long a mark can be undone, and after which it can be purged. */
const DAYS = 30;
/** The command waits this long for a row another transaction holds, then gives up. */
const LOCK_WAIT = "2s";
const LOCK = [0x43433231, 1] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The only shapes a purge removes: one uploaded file, or one room's whole store. */
/** One stored version in a room that stays (a person's purge). */
const VERSION = /^collab\/(ws\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/blobs\/([0-9a-f]{64})$/;
const ENTRY = /^(files\/(?!\.\.?$)[^/\\]+|collab\/ws\.[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12})$/;

const SUBJECT = {
  project: "pilot_projects",
  company: "pilot_organizations",
  person: "pilot_users",
} as const;

interface Deletion {
  readonly id: string;
  readonly kind: DeletionKind;
  readonly subject_id: string;
  readonly undone_at: Date | null;
  readonly purged_at: Date | null;
  readonly disabled_by_mark: boolean;
  readonly files: string[];
  readonly replay: boolean;
  readonly due: boolean;
  readonly purgeable_from: Date;
}

const COLUMNS = `id, kind, subject_id, undone_at, purged_at, disabled_by_mark, files, replay,
  marked_at <= now() - interval '${String(DAYS)} days' AS due,
  marked_at + interval '${String(DAYS)} days' AS purgeable_from`;

const count = async (db: PoolClient, sql: string, params: unknown[] = []): Promise<number> =>
  Number((await db.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);

/** One transaction. A plan (`apply` false) is read only, so it cannot change anything. */
async function inTx<T>(db: PoolClient, apply: boolean, work: () => Promise<T>): Promise<T> {
  await db.query(apply ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await db.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
    await db.query("SET LOCAL statement_timeout = 0");
    await db.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await rollback(db);
    throw err;
  }
}

async function active(db: PoolClient, kind: DeletionKind, id: string, lock: boolean) {
  const res = await db.query<Deletion>(
    `SELECT ${COLUMNS} FROM cocurrent_deletions
      WHERE subject_id = $1 AND kind = $2 AND undone_at IS NULL ${lock ? "FOR UPDATE" : ""}`,
    [id, kind],
  );
  return res.rows[0];
}

/**
 * The operator action no route returns: it has no company. A replay can purge a person the
 * restored backup never had; the record then names them only through the deletion.
 */
async function record(db: PoolClient, action: string, deletion: Deletion): Promise<void> {
  await db.query(
    `INSERT INTO pilot_operator_actions (id, target_user_id, action, actor_label, deletion_id)
     VALUES ($1, (SELECT id FROM pilot_users WHERE id = $2), $3, $4, $5)`,
    [
      randomUUID(),
      deletion.kind === "person" ? deletion.subject_id : null,
      action,
      // A uid, not an account name: these records hold ids only.
      `server operator (uid ${String(process.getuid?.() ?? "unknown")})`,
      deletion.id,
    ],
  );
}

const list = (rows: { id: string }[]) => rows.map((r) => r.id).join(", ");

/**
 * A company keeps an admin and a project a PM: refuses while `user` is the only one who could act.
 * The role rows are locked (apply), so the other holder cannot be removed under this command.
 */
async function assertNotSoleHolder(db: PoolClient, user: string, lock: boolean): Promise<void> {
  // A purged company or project needs nobody.
  const gone = "SELECT subject_id FROM cocurrent_deletions WHERE purged_at IS NOT NULL";
  if (lock) {
    await db.query(
      `SELECT 1 FROM pilot_company_member_records WHERE role = 'admin' AND organization_id IN
         (SELECT organization_id FROM pilot_company_member_records WHERE user_id = $1)
        ORDER BY organization_id, user_id FOR UPDATE`,
      [user],
    );
    await db.query(
      `SELECT 1 FROM pilot_membership_records WHERE authority = 'pm' AND removed_at IS NULL
         AND project_id IN (SELECT project_id FROM pilot_membership_records WHERE user_id = $1)
       ORDER BY project_id, user_id FOR UPDATE`,
      [user],
    );
  }
  const companies = await db.query<{ id: string }>(
    `SELECT m.organization_id AS id FROM pilot_company_member_records m
      WHERE m.user_id = $1 AND m.role = 'admin' AND m.organization_id NOT IN (${gone})
        AND NOT EXISTS (SELECT 1 FROM pilot_company_member_records o
                          JOIN pilot_users u ON u.id = o.user_id AND u.disabled_at IS NULL
                         WHERE o.organization_id = m.organization_id AND o.role = 'admin'
                           AND o.user_id <> $1)
      ORDER BY 1`,
    [user],
  );
  const projects = await db.query<{ id: string }>(
    `SELECT m.project_id AS id FROM pilot_membership_records m
       JOIN pilot_project_records p ON p.id = m.project_id
      WHERE m.user_id = $1 AND m.authority = 'pm' AND m.removed_at IS NULL
        AND p.id NOT IN (${gone}) AND p.organization_id NOT IN (${gone})
        AND NOT EXISTS (SELECT 1 FROM pilot_membership_records o
                          JOIN pilot_users u ON u.id = o.user_id AND u.disabled_at IS NULL
                         WHERE o.project_id = m.project_id AND o.authority = 'pm'
                           AND o.removed_at IS NULL AND o.user_id <> $1)
      ORDER BY 1`,
    [user],
  );
  const why = [
    ...(companies.rows.length > 0 ? [`the only admin of company ${list(companies.rows)}`] : []),
    ...(projects.rows.length > 0 ? [`the only PM of project ${list(projects.rows)}`] : []),
  ];
  if (why.length > 0) {
    throw new Refusal(`this person is ${why.join(" and ")}; give somebody else the role first`);
  }
}

async function mark(db: PoolClient, kind: DeletionKind, id: string, apply: boolean) {
  const lock = apply ? "FOR UPDATE" : "";
  const counts: Record<string, number> = {};
  let disable = false;
  if (kind === "person") {
    const found = await db.query<{ disabled_at: Date | null; is_product_admin: boolean }>(
      `SELECT disabled_at, is_product_admin FROM pilot_users u WHERE id = $1
          AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                           WHERE d.subject_id = u.id AND d.undone_at IS NULL)
        ${apply ? "FOR NO KEY UPDATE" : ""}`,
      [id],
    );
    const user = found.rows[0];
    if (user === undefined) throw new Refusal("no such person (or already marked)");
    if (user.is_product_admin) throw new Refusal("an operator account is not deleted");
    await assertNotSoleHolder(db, id, apply);
    disable = user.disabled_at === null;
    counts.accountsDisabled = disable ? 1 : 0;
    counts.devicesStopped = await count(
      db,
      "SELECT count(*) AS n FROM pilot_devices WHERE user_id = $1 AND revoked_at IS NULL",
      [id],
    );
  } else {
    // Through the view: what is already hidden is not found.
    const found = await db.query(`SELECT 1 FROM ${SUBJECT[kind]} WHERE id = $1 ${lock}`, [id]);
    if (found.rowCount === 0) throw new Refusal(`no such ${kind} (or already marked)`);
    const projects = (
      await db.query<{ id: string }>(
        `SELECT id FROM pilot_project_records
          WHERE ${kind === "project" ? "id" : "organization_id"} = $1 ORDER BY id ${lock}`,
        [id],
      )
    ).rows.map((r) => r.id);
    const open = await db.query<{ id: string; n: string }>(
      `SELECT pilot_project_id AS id, count(*) AS n FROM collab_rooms
        WHERE pilot_project_id = ANY($1::uuid[]) AND state = 'open' GROUP BY 1 ORDER BY 1`,
      [projects],
    );
    if (open.rows.length > 0) {
      const each = open.rows.map((r) => `project ${r.id}: ${r.n}`).join(", ");
      throw new Refusal(`open rooms must be closed first (${each})`);
    }
    counts.projects = projects.length;
    counts.devicesStopped = await count(
      db,
      "SELECT count(*) AS n FROM pilot_devices WHERE project_id = ANY($1::uuid[]) AND revoked_at IS NULL",
      [projects],
    );
  }

  // Whose sessions only served it: the person, or a company's people who have no other company.
  const signedIn =
    kind === "person"
      ? "user_id = $1"
      : kind === "company"
        ? `user_id IN (SELECT user_id FROM pilot_company_member_records WHERE organization_id = $1)
           AND user_id NOT IN (SELECT user_id FROM pilot_company_members WHERE organization_id <> $1)
           AND user_id NOT IN (SELECT id FROM pilot_users WHERE is_product_admin)`
        : null;
  if (signedIn !== null) {
    const live = `${signedIn} AND revoked_at IS NULL AND expires_at > now()`;
    counts.sessionsSignedOut = await count(
      db,
      `SELECT count(*) AS n FROM pilot_sessions WHERE ${live}`,
      [id],
    );
  }
  if (!apply) return { counts };

  const made = await db.query<Deletion>(
    `INSERT INTO cocurrent_deletions (id, kind, subject_id, disabled_by_mark)
     VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
    [randomUUID(), kind, id, disable],
  );
  const deletion = made.rows[0] as Deletion;
  if (signedIn !== null) {
    await db.query(
      `UPDATE pilot_sessions SET revoked_at = now() WHERE ${signedIn} AND revoked_at IS NULL`,
      [id],
    );
  }
  if (disable) await db.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [id]);
  await record(db, "deletion.marked", deletion);
  return { counts, purgeableFrom: deletion.purgeable_from };
}

interface Stale {
  readonly memberships: { project: string; user: string }[];
  readonly approvers: { project: string; user: string }[];
  readonly devices: { id: string }[];
  readonly pairings: { id: string }[];
}

/** SQL: `user` is no longer in the company of project `p`, or has been purged. */
const over = (user: string) =>
  `(NOT EXISTS (SELECT 1 FROM pilot_company_member_records c
      WHERE c.organization_id = p.organization_id AND c.user_id = ${user})
    OR EXISTS (SELECT 1 FROM cocurrent_deletions x
      WHERE x.subject_id = ${user} AND x.undone_at IS NULL AND x.purged_at IS NOT NULL))`;

/**
 * What an undo would bring back that must not come back: access of a person who is no longer in
 * the company, or has been deleted. A disabled account is not one of them: it cannot sign in or use
 * a device, and enabling it again should find its places, as if nothing had been marked.
 */
async function staleAccess(db: PoolClient, kind: DeletionKind, id: string): Promise<Stale> {
  const column = { project: "p.id", company: "p.organization_id", person: null }[kind];
  const scope = (user: string) => `${column ?? user} = $1`;
  const rows = async <T extends object>(sql: string): Promise<T[]> =>
    (await db.query<T>(sql, [id])).rows;

  // Team places need no check: one cannot exist without a place in the company (foreign key), and
  // a person purge removes theirs.
  return {
    memberships: await rows(
      `SELECT m.project_id AS project, m.user_id AS "user" FROM pilot_membership_records m
         JOIN pilot_project_records p ON p.id = m.project_id
        WHERE m.removed_at IS NULL AND ${scope("m.user_id")} AND ${over("m.user_id")}
        ORDER BY 1, 2`,
    ),
    approvers: await rows(
      `SELECT l.pilot_project_id AS project, l.lead_user_id AS "user" FROM collab_project_leads l
         JOIN pilot_project_records p ON p.id = l.pilot_project_id
        WHERE ${scope("l.lead_user_id")} AND ${over("l.lead_user_id")} ORDER BY 1`,
    ),
    devices: await rows(
      `SELECT d.id FROM pilot_device_records d JOIN pilot_project_records p ON p.id = d.project_id
        WHERE d.revoked_at IS NULL AND ${scope("d.user_id")} AND ${over("d.user_id")}`,
    ),
    // Approved and not yet claimed: it would still make a device.
    pairings: await rows(
      `SELECT a.id FROM pilot_device_pairings a JOIN pilot_project_records p ON p.id = a.project_id
        WHERE a.state = 'approved' AND a.expires_at > now() AND ${scope("a.approved_by")}
          AND ${over("a.approved_by")}`,
    ),
  };
}

async function endStale(db: PoolClient, stale: Stale): Promise<void> {
  // The approver slot first (lock order in approver.ts).
  for (const { project, user } of stale.approvers) await clearApproverIfHeldBy(db, project, user);
  for (const { project, user } of stale.memberships) {
    await removeMembership(db, project, user, null);
  }
  await db.query("UPDATE pilot_device_records SET revoked_at = now() WHERE id = ANY($1::uuid[])", [
    stale.devices.map((d) => d.id),
  ]);
  await db.query("UPDATE pilot_device_pairings SET expires_at = now() WHERE id = ANY($1::uuid[])", [
    stale.pairings.map((p) => p.id),
  ]);
}

async function undo(db: PoolClient, kind: DeletionKind, id: string, apply: boolean) {
  const deletion = await active(db, kind, id, apply);
  if (deletion === undefined) throw new Refusal(`no ${kind} of that id is marked`);
  if (deletion.purged_at !== null || deletion.replay) throw new Refusal("it has been purged");
  if (deletion.due) throw new Refusal(`the ${String(DAYS)} days to undo are over`);
  // Read before the mark is lifted, so a plan and the run count the same.
  const stale = await staleAccess(db, kind, id);
  const counts = {
    restored: 1,
    accountsEnabled: deletion.disabled_by_mark ? 1 : 0,
    membershipsEnded: stale.memberships.length,
    devicesRevoked: stale.devices.length,
    pairingsExpired: stale.pairings.length,
    approversCleared: stale.approvers.length,
  };
  if (apply) {
    await db.query("UPDATE cocurrent_deletions SET undone_at = now() WHERE id = $1", [deletion.id]);
    if (deletion.disabled_by_mark) {
      await db.query("UPDATE pilot_users SET disabled_at = NULL WHERE id = $1", [id]);
    }
    if (kind === "person") {
      // Every session, also one a sign-in that was under way at the mark made after it.
      await db.query(
        "UPDATE pilot_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
        [id],
      );
    }
    await endStale(db, stale);
    await record(db, "deletion.undone", deletion);
  }
  return { counts, purgeableFrom: deletion.purgeable_from };
}

/**
 * A project's or company's rows, by data-map.ts: deleted, or kept without content (PURGE_KEEPS).
 * Returns the files that go with them.
 */
async function purgeScope(
  db: PoolClient,
  kind: "project" | "company",
  id: string,
  apply: boolean,
  dataRoot: string,
  counts: Record<string, number>,
): Promise<string[]> {
  if (!UUID.test(id)) throw new Refusal("the id must be a UUID");
  // A table nobody mapped would keep the customer's rows without a word.
  const unmapped = (
    await db.query<{ t: string }>(
      "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'",
    )
  ).rows
    .map((r) => r.t)
    .filter((t) => !UNMAPPED_TABLES.includes(t) && !DATA_MAP.some((e) => e.table === t));
  if (unmapped.length > 0) {
    throw new Refusal(`data-map.ts does not list these tables: ${unmapped.join(", ")}`);
  }

  // The sets are written down first: the tables they are read from are emptied as it goes. No
  // person is in scope (x_users empty), so no account, session or sign-in bucket is touched.
  const sets = idSetList(kind, id).map(([name, sql]): readonly [string, string] =>
    name === "x_users" ? [name, "SELECT NULL::uuid AS id WHERE false"] : [name, sql],
  );
  // A plan cannot write temporary tables, so it reads the same sets as CTEs.
  const cte = `WITH ${sets.map(([name, sql]) => `${name} AS (${sql})`).join(", ")}`;
  if (apply) {
    await db.query("SELECT cocurrent_allow_audit_purge()");
    await db.query("SELECT cocurrent_allow_content_purge()");
    // In order: a set may name one written before it.
    for (const [name, sql] of sets) {
      await db.query(`CREATE TEMP TABLE ${name} ON COMMIT DROP AS ${sql}`);
    }
  }
  const prefix = apply ? "" : cte;

  const uploads = (
    await db.query<{ name: string }>(
      `${prefix} SELECT storage_name AS name FROM pilot_files
        WHERE project_id IN (SELECT id FROM x_projects)`,
    )
  ).rows.map((r) => `files/${r.name}`);
  const rooms = (await db.query<{ ws: string }>(`${prefix} SELECT ws FROM x_rooms`)).rows.map(
    (r) => r.ws,
  );
  const stored = await db.query<{ ws: string; dir: string }>(
    `${prefix} SELECT DISTINCT project_id AS ws, blobs_dir AS dir FROM session_snapshots
      WHERE project_id IN (SELECT ws FROM x_rooms)`,
  );
  // Before any row goes: with the wrong data directory the rows would go and the files stay.
  try {
    checkRoomStores(dataRoot, rooms, stored.rows);
  } catch {
    // Its message holds paths, which this command does not print.
    throw new Refusal(
      "a room's stored files are not in this data directory, or are linked elsewhere: " +
        "check COCURRENT_PILOT_DATA_DIR",
    );
  }
  if (
    uploads.length > 0 &&
    !uploads.some((u) => statSync(join(dataRoot, u), { throwIfNoEntry: false }))
  ) {
    throw new Refusal(
      "none of the uploaded files is in the data directory: is COCURRENT_PILOT_DATA_DIR the server's?",
    );
  }
  const files = [...uploads, ...rooms.map((ws) => `collab/${ws}`)];
  counts.uploads = uploads.length;
  counts.roomStores = rooms.length;

  for (const { table, tenant } of DATA_MAP) {
    if (tenant === null) continue;
    const keep = PURGE_KEEPS[table];
    if (keep === null) continue;
    const kept = keep !== undefined;
    let n: number;
    if (!apply) {
      n = await count(db, `${prefix} SELECT count(*) AS n FROM ${table} WHERE ${tenant}`);
    } else {
      const sql = kept
        ? `UPDATE ${table} SET ${keep} WHERE ${tenant}`
        : `DELETE FROM ${table} WHERE ${tenant}`;
      n = (await db.query(sql)).rowCount ?? 0;
    }
    if (n > 0) counts[kept ? `scrubbed.${table}` : `deleted.${table}`] = n;
  }
  return files;
}

/** Takes a person's name, sign-in data and device names; what they wrote and did stays. */
async function purgePerson(
  db: PoolClient,
  user: string,
  apply: boolean,
  counts: Record<string, number>,
): Promise<string[]> {
  const originals = await purgeComparisons(db, user, apply);
  if (originals.length > 0) counts.originalsRemoved = originals.length;
  const ids = async (sql: string): Promise<string[]> =>
    (await db.query<{ id: string }>(sql, [user])).rows.map((r) => r.id);
  const devices = await ids("SELECT id::text FROM pilot_device_records WHERE user_id = $1");
  const sessions = await ids("SELECT id::text FROM pilot_sessions WHERE user_id = $1");
  // The activity log too: expiry deletes a pairing row a day after it is used or expired, and the
  // log still holds the device name under its id.
  const pairings = await ids(
    `SELECT id::text FROM pilot_device_pairings WHERE approved_by = $1
        OR device_id IN (SELECT id FROM pilot_device_records WHERE user_id = $1)
     UNION SELECT substr(subject_ref, 9) FROM pilot_activity
      WHERE actor_id = $1 AND action = 'device.pairing_approved' AND subject_ref LIKE 'pairing:%'`,
  );
  const memberships = await ids(
    "SELECT project_id::text AS id FROM pilot_membership_records WHERE user_id = $1 AND removed_at IS NULL",
  );
  counts.devicesRenamed = devices.length;
  counts.sessionsDeleted = sessions.length;
  counts.projectMembershipsEnded = memberships.length;

  // Their own rows of the activity log, and rows that repeat one of their device names.
  const theirs = [user, ...devices, ...pairings];
  const refs = [...devices.map((d) => `device:${d}`), ...pairings.map((p) => `pairing:${p}`)];
  const activity = "(actor_id = ANY($1::uuid[]) OR subject_ref = ANY($2::text[]))";
  counts.activityRowsScrubbed = await count(
    db,
    `SELECT count(*) AS n FROM pilot_activity WHERE ${activity}`,
    [theirs, refs],
  );
  if (!apply) return originals;

  await db.query("SELECT cocurrent_allow_audit_purge()");
  await db.query(
    `UPDATE pilot_activity SET
       actor_label = CASE WHEN actor_id = ANY($1::uuid[]) THEN 'Deleted person' ELSE actor_label END,
       detail = detail - 'deviceName'
      WHERE ${activity}`,
    [theirs, refs],
  );
  // Their sign-in buckets, while the username is still there to find them by.
  await db.query(
    `DELETE FROM pilot_rate_limits WHERE split_part(bucket_key, ':', 2) = ANY($1::text[])
        OR (split_part(bucket_key, ':', 1) = 'login' AND lower(split_part(bucket_key, ':', 2)) =
            (SELECT username_key FROM pilot_users WHERE id = $2))`,
    [[user, ...devices, ...sessions], user],
  );
  await db.query(
    `UPDATE pilot_device_records SET name = 'Deleted device', revoked_at = coalesce(revoked_at, now())
      WHERE user_id = $1`,
    [user],
  );
  await db.query(
    "UPDATE pilot_device_pairings SET device_name = 'Deleted device' WHERE id = ANY($1::uuid[])",
    [pairings],
  );
  await db.query("DELETE FROM pilot_sessions WHERE user_id = $1", [user]);
  for (const project of memberships) await removeMembership(db, project, user, user);
  await db.query(
    `UPDATE pilot_project_access_requests SET state = 'declined', decided_by = $1, decided_at = now()
      WHERE user_id = $1 AND state = 'pending'`,
    [user],
  );
  await db.query("DELETE FROM pilot_team_managers WHERE user_id = $1", [user]);
  await db.query("DELETE FROM pilot_team_members WHERE user_id = $1", [user]);
  await db.query("DELETE FROM pilot_company_member_records WHERE user_id = $1", [user]);
  await db.query("DELETE FROM pilot_settings WHERE scope = 'user' AND scope_id = $1", [user]);
  await db.query(
    `UPDATE pilot_settings_history SET before = '{}'::jsonb, after = '{}'::jsonb
      WHERE scope = 'user' AND scope_id = $1`,
    [user],
  );
  // Last: a username is a key, so this row lock is the one other companies' writes could wait on.
  await db.query(
    `UPDATE pilot_users SET username = 'deleted-' || id, username_key = 'deleted-' || id,
            display_name = 'Deleted person', password_hash = 'scrypt$removed',
            is_product_admin = false, disabled_at = coalesce(disabled_at, now())
      WHERE id = $1`,
    [user],
  );
  return originals;
}

/**
 * What comparing their work kept (collab/conflicts.ts): the rows about them, and the stored
 * versions only they named. A file a snapshot, someone else's list or versions name stays.
 */
async function purgeComparisons(db: PoolClient, user: string, apply: boolean): Promise<string[]> {
  const theirs = (
    await db.query<{ id: string }>(
      "SELECT p.id FROM collab_participants p JOIN pilot_membership_records m ON m.id = p.member_id WHERE m.user_id = $1",
      [user],
    )
  ).rows.map((r) => r.id);
  const only = await db.query<{ ws: string; sha: string }>(
    `WITH named AS (
       SELECT c.room_id, f ->> 'start' AS sha FROM collab_changes c, jsonb_array_elements(c.files) f
        WHERE c.participant_id = ANY ($1::uuid[])
       UNION SELECT room_id, file FROM collab_versions WHERE participant_id = ANY ($1::uuid[]))
     SELECT DISTINCT r.project_id AS ws, n.sha
       FROM named n JOIN collab_rooms r ON r.id = n.room_id
      WHERE n.sha ~ '^[0-9a-f]{64}$'
        AND NOT EXISTS (SELECT 1 FROM collab_changes o, jsonb_array_elements(o.files) g
                         WHERE o.room_id = n.room_id AND o.participant_id <> ALL ($1::uuid[]) AND g ->> 'start' = n.sha)
        AND NOT EXISTS (SELECT 1 FROM collab_versions v WHERE v.room_id = n.room_id
                           AND v.participant_id <> ALL ($1::uuid[]) AND v.file = n.sha)
        AND NOT EXISTS (SELECT 1 FROM session_snapshots s, jsonb_array_elements(s.manifest -> 'files') g
                         WHERE s.project_id = r.project_id AND g ->> 'sha256' = n.sha)`,
    [theirs],
  );
  if (apply) {
    for (const table of ["collab_findings", "collab_pairs"]) {
      await db.query(`DELETE FROM ${table} WHERE participant_a = ANY ($1::uuid[]) OR participant_b = ANY ($1::uuid[])`, [theirs]);
    }
    await db.query("DELETE FROM collab_versions WHERE participant_id = ANY ($1::uuid[])", [theirs]);
    await db.query("DELETE FROM collab_changes WHERE participant_id = ANY ($1::uuid[])", [theirs]);
  }
  return only.rows.map((r) => `collab/${r.ws}/blobs/${r.sha}`);
}

/**
 * Removes what the purge listed, inside the data directory only. No link is followed: a link in a
 * listed place is removed or left, never its target; a linked parent directory stops the removal.
 */
function removeFiles(dataRoot: string, entries: readonly string[]) {
  const left: string[] = [];
  let removed = 0;
  for (const entry of entries) {
    const path = join(dataRoot, entry);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined) continue;
    const parent = dirname(path);
    if (!ENTRY.test(entry) || realpathSync(parent) !== parent) {
      left.push(entry);
      continue;
    }
    if (info.isDirectory()) {
      // rmSync removes a link inside the tree as a link.
      if (!entry.startsWith("collab/")) {
        left.push(entry);
        continue;
      }
      removed += countFiles(path);
      rmSync(path, { recursive: true });
    } else {
      unlinkSync(path);
      removed += 1;
    }
  }
  return { removed, left };
}

function countFiles(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce(
    (n, e) => n + (e.isDirectory() ? countFiles(join(dir, e.name)) : 1),
    0,
  );
}

/**
 * A version is named by its content, so someone else can save the same bytes after the purge chose
 * it: each goes as expiry removes a file (expire-cli.ts), and one named or saved since stays.
 */
async function removeVersions(pool: Pool, dataRoot: string, entries: readonly string[], chosen: Date) {
  const rooms = new Map<string, string[]>();
  for (const entry of entries) {
    const [, ws, sha] = VERSION.exec(entry)!;
    rooms.set(ws!, [...(rooms.get(ws!) ?? []), sha!]);
  }
  const into = { blobs: 0, bytes: 0, kept: {} };
  const left: string[] = [];
  for (const [ws, shas] of rooms) {
    const store = join(dataRoot, "collab", ws, "blobs");
    if (lstatSync(store, { throwIfNoEntry: false }) === undefined) continue;
    const room = (await pool.query<{ id: string }>("SELECT id FROM collab_rooms WHERE project_id = $1", [ws])).rows[0];
    if (room === undefined) continue;
    if (realpathSync(store) !== store) left.push(...shas.map((sha) => `collab/${ws}/blobs/${sha}`));
    else await removeUnnamed(pool, { id: room.id, ws }, store, shas, chosen, undefined, into);
  }
  return { removed: into.blobs, left };
}

async function finishFiles(
  pool: Pool,
  db: PoolClient,
  deletionId: string,
  dataRoot: string,
  counts: Record<string, number>,
): Promise<void> {
  const res = await db.query<{ files: string[]; purged_at: Date | null }>(
    "SELECT files, purged_at FROM cocurrent_deletions WHERE id = $1",
    [deletionId],
  );
  const files = res.rows[0]?.files ?? [];
  const whole = removeFiles(dataRoot, files.filter((f) => !VERSION.test(f)));
  const versions = await removeVersions(pool, dataRoot, files.filter((f) => VERSION.test(f)), res.rows[0]?.purged_at ?? new Date(0));
  const left = [...whole.left, ...versions.left];
  counts.filesRemoved = (counts.filesRemoved ?? 0) + whole.removed + versions.removed;
  await db.query("UPDATE cocurrent_deletions SET files = $2 WHERE id = $1", [deletionId, left]);
  if (left.length > 0) {
    throw new Refusal(
      `the rows are purged, but ${String(left.length)} stored item(s) are not what was written there ` +
        "(a link or a directory) and were left: look at them, then run the purge again",
    );
  }
}

/** Purges one deletion: rows and the list of files in one transaction, then the files. */
async function purge(
  pool: Pool,
  db: PoolClient,
  options: DeletionOptions,
  dataRoot: string,
  kind: DeletionKind,
  id: string,
): Promise<Record<string, number>> {
  const { apply } = options;
  const replaying = options.action === "replay";
  const counts: Record<string, number> = {};
  const deletionId = await inTx(db, apply, async () => {
    const deletion = await active(db, kind, id, apply);
    if (deletion === undefined) throw new Refusal(`no ${kind} of that id is marked`);
    if (deletion.purged_at !== null && !deletion.replay) {
      counts.filesPending = deletion.files.length;
      return deletion.id;
    }
    // A replay ran in full once already, on the database the backup was taken from.
    if (!deletion.due && !replaying) {
      throw new Refusal(`it can be purged from ${deletion.purgeable_from.toISOString()}`);
    }
    let files: string[] = [];
    if (kind === "person") {
      if (!replaying) await assertNotSoleHolder(db, id, apply);
      files = await purgePerson(db, id, apply, counts);
    } else {
      files = await purgeScope(db, kind, id, apply, dataRoot, counts);
    }
    if (apply) {
      await db.query(
        `UPDATE cocurrent_deletions SET purged_at = now(), replay = false,
                files = files || $2::text[] WHERE id = $1`,
        [deletion.id, files],
      );
      await record(db, "deletion.purged", deletion);
    }
    return deletion.id;
  });
  if (apply) {
    await options.step?.("rows", id);
    await finishFiles(pool, db, deletionId, dataRoot, counts);
  }
  return counts;
}

export async function runDeletion(pool: Pool, options: DeletionOptions): Promise<DeletionReport> {
  const { action, kind, apply } = options;
  const id = options.id?.toLowerCase();
  if (action !== "replay" && (kind === undefined || id === undefined || !UUID.test(id))) {
    throw new Refusal("name one project, company or person by its UUID");
  }
  if (statSync(options.dataDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Refusal("the data directory does not exist or is not a directory");
  }
  const dataRoot = realpathSync(options.dataDir);

  // One deletion command at a time, its file removal included.
  const db = await pool.connect();
  try {
    const got = await db.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1, $2) AS ok", [
      ...LOCK,
    ]);
    if (got.rows[0]?.ok !== true) throw new Refusal("another deletion command is running");
    const head = { action, ...(kind && { kind }), ...(id && { id }), applied: apply };
    if (action === "mark" || action === "undo") {
      const done = await inTx(db, apply, () =>
        (action === "mark" ? mark : undo)(db, kind as DeletionKind, id as string, apply),
      );
      const from = done.purgeableFrom;
      return { ...head, counts: done.counts, ...(from && { purgeableFrom: from.toISOString() }) };
    }
    if (action === "purge") {
      const counts = await purge(pool, db, options, dataRoot, kind as DeletionKind, id as string);
      return { ...head, counts };
    }
    const pending = await db.query<{ kind: DeletionKind; subject_id: string }>(
      `SELECT kind, subject_id FROM cocurrent_deletions
        WHERE replay OR (purged_at IS NOT NULL AND files <> '{}')
        ORDER BY marked_at, id`,
    );
    const counts: Record<string, number> = { purges: pending.rows.length };
    for (const row of pending.rows) {
      const one = await purge(pool, db, options, dataRoot, row.kind, row.subject_id);
      for (const [key, n] of Object.entries(one)) counts[key] = (counts[key] ?? 0) + n;
    }
    return { ...head, counts };
  } finally {
    // Closing the session releases the advisory lock and drops anything a failure left.
    db.release(true);
  }
}

function usage(why: string): number {
  process.stderr.write(
    `${why}\nusage: delete-cli (mark|undo|purge) (--project|--company|--person) <id> [--apply]\n` +
      "       delete-cli replay [--apply]\n",
  );
  return 2;
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        project: { type: "string" },
        company: { type: "string" },
        person: { type: "string" },
        apply: { type: "boolean" },
      },
    });
  } catch {
    return usage("unknown or incomplete option");
  }
  const { values, positionals } = parsed;
  const action = positionals[0] as DeletionAction;
  if (positionals.length !== 1 || !["mark", "undo", "purge", "replay"].includes(action)) {
    return usage("say mark, undo, purge or replay");
  }
  const named = (["project", "company", "person"] as const).filter((k) => values[k] !== undefined);
  if (named.length !== (action === "replay" ? 0 : 1)) {
    return usage("name exactly one project, company or person (none for replay)");
  }
  const kind = named[0];
  const dataDir = process.env.COCURRENT_PILOT_DATA_DIR ?? "";
  if (!isAbsolute(dataDir)) {
    process.stderr.write("COCURRENT_PILOT_DATA_DIR must be an absolute path\n");
    return 2;
  }
  const pool = createPool(process.env.COCURRENT_DATABASE_URL ?? null);
  if (pool === null) {
    process.stderr.write("COCURRENT_DATABASE_URL is required\n");
    return 2;
  }
  try {
    const report = await runDeletion(pool, {
      action,
      ...(kind && { kind, id: values[kind] as string }),
      apply: values.apply === true,
      dataDir,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      // A refusal is ours and holds ids and counts. Anything else may hold a path or a value: only
      // its code or name is said.
      const { code, name } = err as { code?: unknown; name?: string };
      const why =
        err instanceof Refusal ? err.message : typeof code === "string" ? code : (name ?? "error");
      process.stderr.write(`deletion failed: ${why}\n`);
      process.exitCode = 1;
    },
  );
}
