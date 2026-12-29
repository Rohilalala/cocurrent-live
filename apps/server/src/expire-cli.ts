/**
 * Operator expiry of old source and runner output (CC-021). The server itself deletes nothing.
 *
 *   COCURRENT_DATABASE_URL=… COCURRENT_PILOT_DATA_DIR=/abs/dir \
 *     node apps/server/dist/expire-cli.js [--days N] [--apply]
 *
 * Without `--apply` it prints what would go and changes nothing. Only rooms are expired. A
 * snapshot something still refers to is kept whatever its age (KEPT below); a blob goes only when
 * no kept manifest of its room names it and the file itself is old. Rows are committed before
 * files are removed, so a stopped run leaves files the next run removes. Room events, uploads and
 * notes are never touched. Exit 0 done, 1 failed (run it again), 2 usage.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, statSync, realpathSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import { withRoomLock } from "./collab/rooms.js";
import { checkRoomStores, listDir } from "./export-cli.js";
import { recordActivity } from "./pilot/routes.js";
import { createPool, rollback } from "./pool.js";

export interface ExpiryOptions {
  /** COCURRENT_PILOT_DATA_DIR. */
  readonly dataDir: string;
  readonly days: number;
  readonly apply: boolean;
  /**
   * For tests, apply only: "rows" once a room's rows are committed and no file is touched yet;
   * "scanned" once its manifests are read, without the room lock; "selected" and "renamed" around
   * each file removal, under the room lock.
   */
  readonly step?: (
    stage: "rows" | "scanned" | "selected" | "renamed",
    name: string,
  ) => Promise<void> | void;
}

export interface Removed {
  snapshots: number;
  blobs: number;
  bytes: number;
  outputs: number;
  outputBytes: number;
  replays: number;
  pairings: number;
}

export interface ProjectExpiry extends Removed {
  /** Older than the period and kept: why, to how many. */
  readonly kept: Record<string, number>;
}

export interface ExpiryReport {
  readonly projects: Record<string, ProjectExpiry>;
  sessions: number;
  rateLimits: number;
}

/** Stored in place of expired runner output, so a reader never sees an empty result. */
export const EXPIRED_OUTPUT = "[runner output expired]";

/** Rows a transaction and files a room lock: what bounds how long a running server waits. */
const ROWS = 200;
const FILES = 200;
const NOBODY = "00000000-0000-0000-0000-000000000000";
const BLOB = /^[a-f0-9]{64}$/;
/** A blob, or what a stopped upload or a stopped expiry left behind. */
const STORED = /^([a-f0-9]{64}$|\.tmp-)/;

/**
 * Every snapshot of room `$2` (its id is `$1`) older than `$3`, with why it is kept, or NULL.
 * The first matching reason is the one counted. An attempt with no result counts as running while
 * it is younger than the period (at least a day; a runner is bounded far below that).
 */
const OLD = `old AS (
  SELECT s.session_id, s.sequence, CASE
    WHEN s.sequence = (SELECT max(x.sequence) FROM session_snapshots x
                        WHERE x.project_id = $2 AND x.session_id = s.session_id)
      THEN 'latest of its session'
    WHEN EXISTS (SELECT 1 FROM collab_contributions c
                  WHERE c.project_id = $2 AND c.session_id = s.session_id
                    AND c.final_sequence = s.sequence)
      THEN 'retained by a contribution'
    WHEN EXISTS (SELECT 1 FROM collab_contribution_views v
                  WHERE v.project_id = $2 AND v.session_id = s.session_id
                    AND v.sequence = s.sequence)
      THEN 'behind a contribution view'
    WHEN EXISTS (SELECT 1 FROM collab_contributions c, jsonb_array_elements(c.transfers) t
                  WHERE c.project_id = $2 AND c.session_id = s.session_id
                    AND (t ->> 'checkpointSequence')::bigint = s.sequence)
      THEN 'checkpoint of an accepted handoff'
    WHEN EXISTS (SELECT 1 FROM collab_handoffs h
                  WHERE h.room_id = $1 AND h.state = 'offered'
                    AND 'pt.' || h.from_participant_id::text = s.session_id
                    AND h.checkpoint_sequence = s.sequence)
      THEN 'checkpoint of an open handoff'
    WHEN EXISTS (SELECT 1 FROM runner_jobs j
                   JOIN attempts a ON a.attempt_id = j.attempt_id,
                        jsonb_array_elements(j.job -> 'participants') p
                  WHERE a.project_id = $2 AND p ->> 'sessionId' = s.session_id
                    AND (p ->> 'sequence')::bigint = s.sequence
                    AND (a.attempt_id = (SELECT current_attempt_id FROM project_attempt_cursor
                                          WHERE project_id = $2)
                         OR (a.created_at >= $3 AND NOT EXISTS (
                               SELECT 1 FROM attempt_results r WHERE r.attempt_id = a.attempt_id))))
      THEN 'used by the current or an unfinished attempt'
    END AS kept
    FROM session_snapshots s
   WHERE s.project_id = $2 AND s.admitted_at < $3
)`;

/**
 * The one reason that quotes a container's stderr (runner `demo-runner.ts`); it is copied into the
 * projection. Room projections name the record instead of holding the logs (`roomProjector`).
 */
const STDERR_REASON = "container could not be created:%";
const SHORT_REASON = `'{"setupReason": "container could not be created"}'::jsonb`;
const shortened = (column: string) =>
  `CASE WHEN ${column} ->> 'setupReason' LIKE '${STDERR_REASON}'
        THEN ${column} || ${SHORT_REASON} ELSE ${column} END`;

/** Results of room `$1`'s workspace older than `$2` that still hold output. */
const OUTPUT = `FROM attempt_results
  WHERE project_id = $1 AND recorded_at < $2 AND NOT result ? 'outputExpired'
    AND (result ->> 'logs' <> '' OR result ? 'output'
         OR result ->> 'setupReason' LIKE '${STDERR_REASON}')`;
/** The bytes of a result's output, what was stored before `output` included. */
const OUTPUT_BYTES = `coalesce(octet_length(result ->> 'logs'), 0)
  + coalesce(octet_length(result ->> 'output'), 0)`;
const CURRENT = "(SELECT current_attempt_id FROM project_attempt_cursor WHERE project_id = $1)";

interface Room {
  readonly id: string;
  readonly ws: string;
  readonly project: string;
}

interface Cutoffs {
  readonly old: Date;
  /** Housekeeping rows are only removed once they have had no effect for a day. */
  readonly day: Date;
}

/** Housekeeping: rows that no longer have any effect. `$1` is a day ago. */
const HOUSEKEEPING = {
  replays: ["collab_request_ledger", "expires_at < $1 AND room_id = $2"],
  pairings: [
    "pilot_device_pairings",
    "(expires_at < $1 OR (state = 'claimed' AND claimed_at < $1)) AND project_id = $2",
  ],
  // Not "revoked" alone: restoring an older backup applies revocations from the rows that are
  // left (infra/backup.sh), so a revoked session stays until it could not be used again anyway.
  sessions: ["pilot_sessions", "expires_at < $1"],
  rateLimits: [
    "pilot_rate_limits",
    "window_started_at < $1 AND (locked_until IS NULL OR locked_until < $1)",
  ],
} as const;

const count = async (db: Pool | PoolClient, sql: string, params: unknown[]): Promise<number> =>
  Number((await db.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);

async function housekeeping(
  db: Pool | PoolClient,
  kind: keyof typeof HOUSEKEEPING,
  params: unknown[],
  apply: boolean,
): Promise<number> {
  const [table, where] = HOUSEKEEPING[kind];
  if (!apply) return count(db, `SELECT count(*) AS n FROM ${table} WHERE ${where}`, params);
  let total = 0;
  for (;;) {
    // The condition twice: a row used again between the two reads is re-checked and stays.
    const { rowCount } = await db.query(
      `DELETE FROM ${table} WHERE ${where}
          AND ctid IN (SELECT ctid FROM ${table} WHERE ${where} LIMIT ${String(ROWS)})`,
      params,
    );
    if (!rowCount) return total;
    total += rowCount;
  }
}

async function keptRows(
  db: Pool | PoolClient,
  room: Room,
  cut: Cutoffs,
  into: ProjectExpiry,
): Promise<void> {
  const snapshots = await db.query<{ kept: string; n: string }>(
    `WITH ${OLD} SELECT kept, count(*) AS n FROM old WHERE kept IS NOT NULL GROUP BY 1`,
    [room.id, room.ws, cut.old],
  );
  for (const { kept, n } of snapshots.rows) add(into.kept, `snapshots: ${kept}`, Number(n));
  const current = await count(db, `SELECT count(*) AS n ${OUTPUT} AND attempt_id = ${CURRENT}`, [
    room.ws,
    cut.old,
  ]);
  add(into.kept, "runner outputs: current attempt", current);
}

function add(into: Record<string, number>, key: string, n: number): void {
  if (n > 0) into[key] = (into[key] ?? 0) + n;
}

/** Stored files of the room's store whose own age is past the period. */
function oldFiles(store: string, old: Date): string[] {
  return listDir(store)
    .filter((name) => {
      if (!STORED.test(name)) return false;
      const info = lstatSync(join(store, name), { throwIfNoEntry: false });
      return info?.isFile() === true && info.mtime < old;
    })
    .toSorted();
}

/** Those of `names` a manifest of the room would still name once the plan's rows are gone. */
async function namedInPlan(
  db: PoolClient,
  room: Room,
  store: string,
  names: string[],
  cut: Cutoffs,
): Promise<Set<string>> {
  const res = await db.query<{ sha: string }>(
    `WITH ${OLD}
     SELECT DISTINCT f ->> 'sha256' AS sha
       FROM session_snapshots s, jsonb_array_elements(s.manifest -> 'files') f
      WHERE (s.project_id = $2 OR s.blobs_dir = $4) AND f ->> 'sha256' = ANY($5)
        AND NOT EXISTS (SELECT 1 FROM old o WHERE o.kept IS NULL AND s.project_id = $2
                          AND o.session_id = s.session_id AND o.sequence = s.sequence)`,
    [room.id, room.ws, cut.old, store, names.filter((n) => BLOB.test(n))],
  );
  return new Set([...res.rows.map((r) => r.sha), ...(await originals(db, room, names))]);
}

/** Those of `names` that are a version the comparison still reads (collab/conflicts.ts). */
async function originals(db: Pool | PoolClient, room: Pick<Room, "id" | "ws">, names: string[]): Promise<string[]> {
  const res = await db.query<{ sha: string }>(
    `SELECT f ->> 'start' AS sha
       FROM collab_changes c, jsonb_array_elements(c.files) f
      WHERE c.room_id = $1 AND f ->> 'start' = ANY($2)
     UNION SELECT file FROM collab_versions WHERE room_id = $1 AND file = ANY($2)`,
    [room.id, names],
  );
  return res.rows.map((r) => r.sha);
}

async function plan(
  db: PoolClient,
  room: Room,
  store: string,
  cut: Cutoffs,
  into: ProjectExpiry,
): Promise<void> {
  into.snapshots += await count(
    db,
    `WITH ${OLD} SELECT count(*) AS n FROM old WHERE kept IS NULL`,
    [room.id, room.ws, cut.old],
  );
  await keptRows(db, room, cut, into);
  const outputs = await db.query<{ n: string; bytes: string }>(
    `SELECT count(*) AS n, coalesce(sum(${OUTPUT_BYTES}), 0) AS bytes
       ${OUTPUT} AND attempt_id IS DISTINCT FROM ${CURRENT}`,
    [room.ws, cut.old],
  );
  into.outputs += Number(outputs.rows[0]?.n);
  into.outputBytes += Number(outputs.rows[0]?.bytes);
  const files = oldFiles(store, cut.old);
  const referenced = await namedInPlan(db, room, store, files, cut);
  add(into.kept, "blobs: named by a kept snapshot", referenced.size);
  for (const name of files.filter((f) => !referenced.has(f))) {
    into.blobs += 1;
    into.bytes += statSync(join(store, name)).size;
  }
  into.replays += await housekeeping(db, "replays", [cut.day, room.id], false);
}

/** One batch of the room's rows, under the room lock. True when there may be more. */
async function expireRows(
  pool: Pool,
  room: Room,
  cut: Cutoffs,
  days: number,
  into: ProjectExpiry,
): Promise<boolean> {
  const gone = await withRoomLock(pool, room.id, null, async (db) => {
    const snapshots = await db.query(
      `WITH ${OLD}
       DELETE FROM session_snapshots s
        USING (SELECT session_id, sequence FROM old WHERE kept IS NULL LIMIT ${String(ROWS)}) d
        WHERE s.project_id = $2 AND s.session_id = d.session_id AND s.sequence = d.sequence`,
      [room.id, room.ws, cut.old],
    );
    // Conflicts long cleared, and the change lists of those who are gone.
    await db.query("DELETE FROM collab_findings WHERE room_id = $1 AND resolved_at < $2", [room.id, cut.old]);
    // And what was still open with someone who is gone.
    await db.query(
      `DELETE FROM collab_findings f WHERE f.room_id = $1 AND f.first_seen < $2 AND EXISTS (
         SELECT 1 FROM collab_participants p
           JOIN pilot_membership_records m ON m.id = p.member_id
           JOIN pilot_users u ON u.id = m.user_id
          WHERE p.id IN (f.participant_a, f.participant_b)
            AND (p.state IN ('finished', 'left') OR m.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL))`,
      [room.id, cut.old],
    );
    // Versions past the period: all of someone who is gone. Of someone active, all but what a
    // comparison still needs: what their newest snapshot holds, a version someone else also had of
    // a file it still changes (without it the two would be compared from their starts, and could
    // be warned about work one took from the other), and the files of an open finding.
    await db.query(
      `DELETE FROM collab_versions v
        USING collab_participants p
           JOIN pilot_membership_records m ON m.id = p.member_id
           JOIN pilot_users u ON u.id = m.user_id
        WHERE v.room_id = $1 AND p.id = v.participant_id AND v.seen_at < $2 AND (
          p.state IN ('finished', 'left') OR m.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL
          OR NOT (
            EXISTS (SELECT 1 FROM jsonb_array_elements((
                      SELECT s.manifest -> 'files' FROM session_snapshots s
                       WHERE s.project_id = $3 AND s.session_id = 'pt.' || p.id::text
                       ORDER BY s.sequence DESC LIMIT 1)) f
                     WHERE f ->> 'path' = v.path AND (f ->> 'sha256' = v.file OR EXISTS (
                             SELECT 1 FROM collab_versions o WHERE o.room_id = v.room_id
                                AND o.participant_id <> v.participant_id AND o.path = v.path AND o.saved = v.saved)))
            OR EXISTS (SELECT 1 FROM collab_findings c
                        WHERE c.room_id = v.room_id AND c.resolved_at IS NULL AND p.id IN (c.participant_a, c.participant_b)
                          AND v.path IN (c.cause_file, c.effect_file))))`,
      [room.id, cut.old, room.ws],
    );
    await db.query(
      `DELETE FROM collab_changes c USING collab_participants p
        WHERE c.room_id = $1 AND p.id = c.participant_id AND p.state IN ('finished', 'left')
          AND c.updated_at < $2`,
      [room.id, cut.old],
    );
    // Both columns: a NULL projection stays NULL.
    const outputs = await db.query<{ bytes: number }>(
      `WITH d AS (
         SELECT attempt_id, ${OUTPUT_BYTES} AS bytes
           ${OUTPUT} AND attempt_id IS DISTINCT FROM ${CURRENT}
          LIMIT ${String(ROWS)} FOR UPDATE)
       UPDATE attempt_results r
          SET result = (${shortened("r.result")} - 'output')
                || jsonb_build_object('logs', $3::text, 'outputExpired', true),
              projection = ${shortened("r.projection")}
         FROM d WHERE r.attempt_id = d.attempt_id
       RETURNING d.bytes`,
      [room.ws, cut.old, EXPIRED_OUTPUT],
    );
    const batch = {
      snapshots: snapshots.rowCount ?? 0,
      runnerOutputs: outputs.rows.length,
      outputBytes: outputs.rows.reduce((sum, r) => sum + r.bytes, 0),
    };
    // In the same transaction, so an export says what has expired (export-cli.ts).
    if (batch.snapshots + batch.runnerOutputs > 0) {
      await recordActivity(db, {
        projectId: room.project,
        action: "data.expired",
        actorKind: "user",
        actorId: NOBODY, // the command has no signed-in user
        actorLabel: `server operator (${osUser()})`,
        subjectRef: `expiry:${randomUUID()}`,
        detail: { snapshots: batch.snapshots, runnerOutputs: batch.runnerOutputs, days },
      });
    }
    return batch;
  });
  into.snapshots += gone.snapshots;
  into.outputs += gone.runnerOutputs;
  into.outputBytes += gone.outputBytes;
  return gone.snapshots === ROWS || gone.runnerOutputs === ROWS;
}

/** Those of `shas` that any manifest of the room names, however long that takes to read. */
async function scanned(pool: Pool, room: Pick<Room, "id" | "ws">, store: string, shas: string[]) {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN READ ONLY");
    // No statement bound: no lock is held, and a huge room must not be killed half way.
    await client.query("SET LOCAL statement_timeout = 0");
    const res = await client.query<{ sha: string }>(
      `SELECT DISTINCT f ->> 'sha256' AS sha
         FROM session_snapshots s, jsonb_array_elements(s.manifest -> 'files') f
        WHERE (s.project_id = $1 OR s.blobs_dir = $2) AND f ->> 'sha256' = ANY($3)`,
      [room.ws, store, shas],
    );
    const kept = await originals(client, room, shas);
    await client.query("COMMIT");
    return new Set([...res.rows.map((r) => r.sha), ...kept]);
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Those of `shas` named by a manifest admitted after `after`: each session's sequence then. */
async function namedSince(
  db: PoolClient,
  room: Pick<Room, "id" | "ws">,
  after: { session_id: string; sequence: string }[],
  shas: string[],
): Promise<Set<string>> {
  const res = await db.query<{ sha: string }>(
    `SELECT DISTINCT f ->> 'sha256' AS sha
       FROM session_snapshots s
       LEFT JOIN unnest($2::text[], $3::bigint[]) AS b(session_id, sequence)
         ON b.session_id = s.session_id,
            jsonb_array_elements(s.manifest -> 'files') f
      WHERE s.project_id = $1 AND (b.sequence IS NULL OR s.sequence > b.sequence)
        AND f ->> 'sha256' = ANY($4)`,
    [room.ws, after.map((r) => r.session_id), after.map((r) => r.sequence), shas],
  );
  return new Set([...res.rows.map((r) => r.sha), ...(await originals(db, room, shas))]);
}

/**
 * The room's unnamed files. Reading every manifest is too slow to do under the room lock, so:
 * the lock is taken once to read each session's latest sequence (admission holds it until it
 * commits, so nothing is half admitted then), the manifests are read without it, and each batch
 * checks under the lock only what was admitted since. A later admission always has a higher
 * sequence (transport.ts decideSequence, and the latest is never expired), never `admitted_at`,
 * which a transaction fixes before it commits. So a manifest is admitted either before a file's
 * batch (and names the blob) or after (and sees it gone). An upload told "reused" takes no lock
 * but touches the file first (transport.ts storeBlob), so the file is moved aside and its age
 * read again: touched in between, it goes back.
 */
async function expireFiles(
  pool: Pool,
  room: Room,
  store: string,
  cut: Cutoffs,
  step: ExpiryOptions["step"],
  into: ProjectExpiry,
): Promise<void> {
  await removeUnnamed(pool, room, store, oldFiles(store, cut.old), cut.old, step, into);
}

/**
 * Those of `files` in a room's store that nothing names and nothing has touched since `old`. The
 * one way a stored file is removed while the server runs: expiry, and the purge of a person.
 */
export async function removeUnnamed(
  pool: Pool,
  room: Pick<Room, "id" | "ws">,
  store: string,
  files: readonly string[],
  old: Date,
  step: ExpiryOptions["step"],
  into: Pick<ProjectExpiry, "blobs" | "bytes" | "kept">,
): Promise<void> {
  if (files.length === 0) return;
  const after = await withRoomLock(
    pool,
    room.id,
    null,
    async (db) =>
      (
        await db.query<{ session_id: string; sequence: string }>(
          `SELECT session_id, max(sequence)::text AS sequence FROM session_snapshots
            WHERE project_id = $1 GROUP BY session_id`,
          [room.ws],
        )
      ).rows,
  );
  const referenced = await scanned(
    pool,
    room,
    store,
    files.filter((n) => BLOB.test(n)),
  );
  add(into.kept, "blobs: named by a kept snapshot", referenced.size);
  const unnamed = files.filter((f) => !referenced.has(f));
  await step?.("scanned", room.ws);
  for (let at = 0; at < unnamed.length; at += FILES) {
    const batch = unnamed.slice(at, at + FILES);
    await withRoomLock(pool, room.id, null, async (db) => {
      const since = await namedSince(db, room, after, batch);
      add(into.kept, "blobs: named by a kept snapshot", since.size);
      for (const name of batch.filter((f) => !since.has(f))) {
        const path = join(store, name);
        const aside = join(store, `.tmp-expire-${randomUUID()}`);
        await step?.("selected", name);
        try {
          renameSync(path, aside);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        await step?.("renamed", name);
        const info = lstatSync(aside);
        if (info.mtime >= old) {
          renameSync(aside, path);
          continue;
        }
        unlinkSync(aside);
        into.blobs += 1;
        into.bytes += info.size;
      }
    });
  }
}

function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return `uid ${String(process.getuid?.() ?? "unknown")}`;
  }
}

export async function expireData(pool: Pool, options: ExpiryOptions): Promise<ExpiryReport> {
  const { days, apply, step } = options;
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("days must be at least 1");
  if (statSync(options.dataDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`the data directory ${options.dataDir} does not exist or is not a directory`);
  }
  const dataRoot = realpathSync(options.dataDir);
  const report: ExpiryReport = { projects: {}, sessions: 0, rateLimits: 0 };
  const of = (project: string): ProjectExpiry =>
    (report.projects[project] ??= {
      snapshots: 0,
      blobs: 0,
      bytes: 0,
      outputs: 0,
      outputBytes: 0,
      replays: 0,
      pairings: 0,
      kept: {},
    });

  // One client for everything outside the room locks. A plan is one read-only transaction.
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    if (!apply) {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = 0");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    }
    const at = await client.query<{ old: Date; day: Date }>(
      "SELECT now() - make_interval(days => $1) AS old, now() - interval '1 day' AS day",
      [days],
    );
    const cut = at.rows[0] as Cutoffs;
    const rooms = (
      await client.query<Room>(
        `SELECT id, project_id AS ws, pilot_project_id AS project FROM collab_rooms
          ORDER BY pilot_project_id, id`,
      )
    ).rows;
    const stored = await client.query<{ ws: string; dir: string }>(
      `SELECT DISTINCT s.project_id AS ws, s.blobs_dir AS dir
         FROM session_snapshots s JOIN collab_rooms r ON r.project_id = s.project_id`,
    );
    // Before anything is changed: with the wrong directory, no file would be found to remove.
    checkRoomStores(
      dataRoot,
      rooms.map((r) => r.ws),
      stored.rows,
    );
    for (const room of rooms) {
      const store = join(dataRoot, "collab", room.ws, "blobs");
      const into = of(room.project);
      if (!apply) {
        await plan(client, room, store, cut, into);
        continue;
      }
      while (await expireRows(pool, room, cut, days, into));
      await keptRows(client, room, cut, into);
      await step?.("rows", room.ws);
      await expireFiles(pool, room, store, cut, step, into);
      into.replays += await housekeeping(client, "replays", [cut.day, room.id], true);
    }
    const paired = await client.query<{ id: string }>(
      "SELECT DISTINCT project_id AS id FROM pilot_device_pairings ORDER BY 1",
    );
    for (const { id } of paired.rows) {
      const n = await housekeeping(client, "pairings", [cut.day, id], apply);
      if (n > 0) of(id).pairings += n;
    }
    report.sessions = await housekeeping(client, "sessions", [cut.day], apply);
    report.rateLimits = await housekeeping(client, "rateLimits", [cut.day], apply);
    if (!apply) await client.query("COMMIT");
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }
  return report;
}

/** Counts and project ids only: never a path, a name, an address or content. */
export function render(report: ExpiryReport, days: number, apply: boolean): string {
  const lines = [
    apply
      ? `Removed, older than ${String(days)} days:`
      : `Plan only, nothing was changed. Older than ${String(days)} days; --apply removes it:`,
  ];
  for (const [project, p] of Object.entries(report.projects).toSorted()) {
    const kept = Object.entries(p.kept).toSorted();
    const total = p.snapshots + p.blobs + p.outputs + p.replays + p.pairings + kept.length;
    if (total === 0) continue;
    lines.push(
      `project ${project}`,
      `  snapshots ${String(p.snapshots)}, blobs ${String(p.blobs)} (${String(p.bytes)} bytes), ` +
        `runner outputs ${String(p.outputs)} (${String(p.outputBytes)} bytes)`,
      `  replay records ${String(p.replays)}, device pairings ${String(p.pairings)}`,
      ...kept.map(([why, n]) => `  kept, ${why}: ${String(n)}`),
    );
  }
  lines.push(
    "all projects",
    `  sign-in sessions ${String(report.sessions)}, rate-limit counters ${String(report.rateLimits)}`,
  );
  return `${lines.join("\n")}\n`;
}

const USAGE = "usage: expire-cli [--days N] [--apply]   (N: whole days, at least 1; default 30)\n";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: { apply?: boolean; days?: string[] };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { apply: { type: "boolean" }, days: { type: "string", multiple: true } },
    }));
  } catch {
    process.stderr.write(USAGE);
    return 2;
  }
  const [days = "30", ...more] = values.days ?? [];
  if (more.length > 0 || !/^[1-9]\d{0,4}$/.test(days)) {
    process.stderr.write(USAGE);
    return 2;
  }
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
  const apply = values.apply === true;
  try {
    const report = await expireData(pool, { dataDir, days: Number(days), apply });
    process.stdout.write(render(report, Number(days), apply));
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
      process.stderr.write(`expiry failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
