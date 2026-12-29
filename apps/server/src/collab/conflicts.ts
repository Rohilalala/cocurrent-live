import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { isTransportExcludedPath } from "@cocurrent/contracts";
import { quoted } from "@cocurrent/conflicts/render";
import { requireDevice } from "../pilot/auth.js";
import { invalid } from "../pilot/errors.js";
import { onDisk, type Storage } from "../pilot/storage.js";
import type { CompareFinding, CompareInput, Comparer, Side } from "./compare-client.js";
import { appendEvent } from "./events.js";
import { withRoomLock } from "./rooms.js";
import {
  MAX_BLOB_BYTES,
  ended,
  finishedRefusal,
  refuse,
  roomBlobDir,
  roomParticipant,
  storeBlob,
} from "./transport.js";
import { Turns } from "./turns.js";
import { wireId } from "./participants.js";

/**
 * CONFLICT-1: on every admitted save, that participant's work against each other participant's,
 * in the compare process; what clashes is stored and told to the two of them only.
 *
 * The server holds no repository. A companion says which saved files are its person's own change,
 * names what is saved, and sends the version each started from. Two who both once had one version
 * of a file as their change are compared from it; otherwise from their starts.
 * A finding is said only once it has held (both quiet, or two minutes), and cleared only by a newer
 * comparison in which its files have changed. A comparison that fails clears nothing, and after five
 * minutes the two are told that they are not being compared.
 *
 * Nothing here is awaited by a save: a failure, a hang or nonsense from the compare process is one
 * line on the pair and another try.
 */

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_CHANGES = 5_000;
/**
 * What one pair may hold: both sides and their originals, counted before anything is read. Far
 * under the compare process's limits and this process's, which every company shares.
 */
export const BUDGET_BYTES = 8 * 1_048_576;

/** A stored file's size, or null when it is not there. */
const sizeOf = async (dir: string, sha: string): Promise<number | null> =>
  SHA256.test(sha) ? stat(join(dir, sha)).then((s) => s.size, () => null) : null;

/**
 * The bytes these versions would take together, and which were stored when looked at. Stored files
 * never change, so reading only those never reads more than was counted.
 */
async function measure(dir: string, shas: readonly string[]): Promise<{ total: number; stored: Set<string> }> {
  const sizes = new Map<string, number | null>();
  let total = 0;
  for (const sha of shas) {
    let size = sizes.get(sha);
    if (size === undefined) sizes.set(sha, (size = await sizeOf(dir, sha)));
    total += size ?? 0;
  }
  return { total, stored: new Set([...sizes].flatMap(([sha, size]) => (size === null ? [] : [sha]))) };
}
export const QUIET_MS = 30_000;
export const HOLD_MS = 120_000;
const RETRY_MS = 5_000;
export const CANNOT_MS = 300_000;
/** Notices for one pair at a time; the rest are counted in one line. */
const NOTICES = 3;
/** Files one pair is compared over; more is a mass change nobody reads line by line. */
const MAX_PATHS = 1_000;
/** Versions of one file kept per person: a copy is taken of a recent one. */
const VERSIONS = 50;
/** Why two are not being compared, as they read it. */
const WHY: Readonly<Record<string, string>> = {
  "no list of changes": "one of you sends no list of changes",
  "too large to compare": "the changes are too large to compare",
  "disk full": "the server's disk is nearly full",
};
const MAX_RETRY_MS = 300_000;
/** The events table's and the wire's limit for a notice. */
const SUMMARY = 240;
/** Written by tools: two sides of one always differ, and nobody resolves them by hand. */
const GENERATED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock)$|\.min\.(js|css)$/;

export interface ChangedFile {
  readonly path: string;
  /** SHA-256 of the version the person started from; null when the file did not exist. */
  readonly start: string | null;
  /** The text saved now, hashed with CRLF read as LF, and the stored file's own name. */
  readonly saved?: string | null;
  readonly file?: string | null;
  /** When the commit of `start` was made: of two starts, which is the older. */
  readonly at?: number;
  /** Only read (a go.mod), not a change of theirs. */
  readonly context?: boolean;
}

const isSha = (value: unknown): value is string => typeof value === "string" && SHA256.test(value);

const safePath = (p: unknown): p is string =>
  typeof p === "string" && p.length <= 1_024 && !p.startsWith("/") && !/[\0\\]/.test(p) &&
  p.split("/").every((s) => s !== "" && s !== "." && s !== "..") && !isTransportExcludedPath(p);

/** The two routes a companion adds for comparing. A refusal here never blocks its saves. */
export function registerConflictRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; blobRoot: string; storage: Storage; budgetBytes?: number | undefined; listed?: (roomId: string) => void },
): void {
  const { pool, blobRoot, storage } = deps;
  const budget = deps.budgetBytes ?? BUDGET_BYTES;
  void app.register(async (scope: FastifyInstance) => {
    scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    // A starting version: the credential gate of every request (credential-gate.ts), the store of
    // saved files and their limits. A refusal blocks nothing.
    scope.put<{ Params: { roomId: string; sha256: string } }>(
      "/rooms/:roomId/originals/:sha256",
      { bodyLimit: MAX_BLOB_BYTES },
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const { roomId, sha256 } = req.params;
        const body: unknown = req.body;
        if (!SHA256.test(sha256) || !Buffer.isBuffer(body)) throw invalid("an original is an application/octet-stream body named by its sha256");
        const { participant, room } = await roomParticipant(pool, actor, roomId, true);
        if (ended(participant.state)) throw finishedRefusal();
        if (createHash("sha256").update(body).digest("hex") !== sha256) {
          throw refuse("INVALID_INPUT", "BLOB_DIGEST_MISMATCH", "the bytes do not hash to the name");
        }
        const take = await storage.admit(room.pilot_project_id, onDisk(body.length));
        await storeBlob(roomBlobDir(blobRoot, room.project_id), sha256, body, take);
        return reply.code(200).send({ ok: true, data: { sha256 } });
      },
    );

    // Sent before the snapshot it describes, so the comparison its admission starts has both.
    scope.post<{ Params: { roomId: string } }>("/rooms/:roomId/changes", async (req, reply) => {
      const actor = await requireDevice(pool, req);
      const body = (req.body ?? {}) as { sequence?: unknown; files?: unknown };
      const files = body.files as ChangedFile[];
      if (
        !Number.isSafeInteger(body.sequence) || (body.sequence as number) < 1 ||
        !Array.isArray(files) || files.length > MAX_CHANGES ||
        !files.every(
          (f) =>
            safePath(f?.path) && (f.start === null || isSha(f.start)) && (f.saved == null || isSha(f.saved)) && (f.file == null || isSha(f.file)) &&
            (f.at === undefined || (Number.isSafeInteger(f.at) && f.at >= 0)),
        )
      ) {
        throw invalid("changes are a sequence and a list of repository paths with their starting version");
      }
      const { participant, room } = await roomParticipant(pool, actor, req.params.roomId, true);
      if (ended(participant.state)) throw finishedRefusal();
      const starts = files.flatMap((f) => (f.start === null ? [] : [f.start]));
      if ((await measure(roomBlobDir(blobRoot, room.project_id), starts)).total > budget) {
        throw refuse("PAYLOAD_TOO_LARGE", "CHANGES_TOO_LARGE", "these changes are too large to compare");
      }
      const kept: ChangedFile[] = files.map(({ path, start, saved, file, at, context }) => ({
        path, start, saved: saved ?? null, file: file ?? null, ...(at === undefined ? {} : { at }), ...(context === true ? { context } : {}),
      }));
      // One row for each version of the person's own change.
      const versions = kept.filter((f) => f.context !== true && f.saved != null && f.file != null);
      const listed = JSON.stringify(kept);
      const settle = (await storage.admit(room.pilot_project_id, onDisk(Buffer.byteLength(listed))))();
      let stored = false;
      let admitted = false;
      try {
        await withRoomLock(pool, room.id, actor.userId, async (db) => {
          await db.query(
            `INSERT INTO collab_changes (room_id, participant_id, sequence, files) VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (room_id, participant_id, sequence) DO UPDATE SET files = excluded.files, updated_at = now()`,
            [room.id, participant.id, String(body.sequence), listed],
          );
          // The newest two, whatever their numbers, and always the newest admitted snapshot's.
          await db.query(
            `DELETE FROM collab_changes WHERE room_id = $1 AND participant_id = $2 AND sequence NOT IN
               (SELECT sequence FROM collab_changes WHERE room_id = $1 AND participant_id = $2
                 ORDER BY updated_at DESC, sequence DESC LIMIT 2)
               AND sequence IS DISTINCT FROM
               (SELECT max(sequence) FROM session_snapshots WHERE project_id = $3 AND session_id = $4)`,
            [room.id, participant.id, room.project_id, wireId.participant(participant.id)],
          );
          if (versions.length > 0) {
            await db.query(
              `INSERT INTO collab_versions (room_id, participant_id, path, saved, file, sequence)
               SELECT DISTINCT ON (v.path, v.saved) $1, $2, v.path, v.saved, v.file, $3
                 FROM unnest($4::text[], $5::text[], $6::text[]) AS v(path, saved, file)
               ON CONFLICT (room_id, participant_id, path, saved) DO UPDATE SET file = excluded.file, sequence = excluded.sequence`,
              [room.id, participant.id, String(body.sequence), versions.map((f) => f.path), versions.map((f) => f.saved), versions.map((f) => f.file)],
            );
            await db.query(
              `DELETE FROM collab_versions v USING (
                 SELECT path, saved, row_number() OVER (PARTITION BY path ORDER BY sequence DESC) AS n
                   FROM collab_versions WHERE room_id = $1 AND participant_id = $2 AND path = ANY ($3::text[])) o
               WHERE v.room_id = $1 AND v.participant_id = $2 AND v.path = o.path AND v.saved = o.saved AND o.n > $4
                 -- Never a version someone else also had: two are compared from it.
                 AND NOT EXISTS (SELECT 1 FROM collab_versions x WHERE x.room_id = v.room_id
                                    AND x.participant_id <> v.participant_id AND x.path = v.path AND x.saved = v.saved)`,
              [room.id, participant.id, versions.map((f) => f.path), VERSIONS],
            );
          }
          const has = await db.query("SELECT 1 FROM session_snapshots WHERE project_id = $1 AND session_id = $2 AND sequence = $3", [
            room.project_id, wireId.participant(participant.id), String(body.sequence),
          ]);
          admitted = has.rowCount === 1;
        });
        stored = true;
      } finally {
        settle(stored);
      }
      // A list told again after its snapshot was admitted: there is something to compare now.
      // Otherwise the admission that follows starts the comparison.
      if (admitted) deps.listed?.(room.id);
      return reply.code(200).send({ ok: true, data: { files: kept.length } });
    });
  });
}

/* ---------------------------------------------------------------- the words */

interface Words {
  readonly kind: "lines" | "name";
  readonly causeIsReader: boolean;
  readonly causeFile: string;
  readonly effectFile: string;
  readonly symbol: string | null;
  readonly renamedTo: string | null;
  readonly gone: boolean;
  readonly cleared: boolean;
}

/**
 * One notice for one of the two, within the event's 240 characters. Every part that comes from a
 * person or a repository is quoted data with a limit of its own (render.ts): paths are cut from the
 * left, so the file's name stays.
 */
export function notice(w: Words, teammate: string): string {
  for (const [path, word] of [[70, 40], [50, 32], [34, 24], [22, 16], [14, 10]] as const) {
    const file = (p: string) => quoted(p.length > path ? `…${p.slice(1 - path)}` : p, path);
    const name = (s: string | null) => quoted(s ?? "", word);
    const who = quoted(teammate, word);
    const at = file(w.causeFile);
    const change = w.renamedTo === null ? `removed ${name(w.symbol)} from ${at}` : `renamed ${name(w.symbol)} to ${name(w.renamedTo)} in ${at}`;
    const text = w.cleared
      ? `Cleared: no clash is left between your work and ${who}'s in ${file(w.effectFile)}${w.symbol === null ? "" : ` (${name(w.symbol)})`}.`
      : w.kind === "name"
        ? w.causeIsReader
          ? `Conflict: you ${change}; ${who}'s ${file(w.effectFile)} still uses it. Tell ${who}, or keep the old name.`
          : `Conflict: ${who} ${change}; your ${file(w.effectFile)} still uses it. ${w.renamedTo === null ? "Stop using it" : "Use the new name"}, or agree with ${who}.`
        : w.gone
          ? w.causeIsReader
            ? `Conflict: you deleted ${at}, which ${who} edited. Tell ${who}, or keep the file.`
            : `Conflict: ${who} deleted ${at}, which you edited. Agree whether it stays.`
          : `Conflict: you and ${who} changed the same lines of ${at}${w.symbol === null ? "" : ` (both changed ${name(w.symbol)})`}. Agree who keeps which before going on.`;
    if (text.length <= SUMMARY) return text;
  }
  return "Conflict: your saved work clashes with a teammate's. Ask them before going on.";
}

/** The line for what one batch does not say one by one: the count, and as many file names as fit. */
export function andMore(count: number, cleared: boolean, teammate: string, files: readonly string[]): string {
  let line = `and ${String(count)} more ${cleared ? "cleared" : "clashes"} with ${quoted(teammate, 40)}`;
  for (const [i, file] of [...new Set(files)].entries()) {
    const next = `${line}${i === 0 ? ": " : ", "}${quoted(file.length > 60 ? `…${file.slice(-59)}` : file, 60)}`;
    if (next.length > SUMMARY) break;
    line = next;
  }
  return line;
}

/* -------------------------------------------------------------- the pairs */

interface Pair {
  readonly room: string;
  readonly company: string;
  readonly a: string;
  readonly b: string;
}

interface Participant {
  readonly id: string;
  readonly name: string;
  readonly state: string;
}

/** Per file and side: the saved bytes, whether the file was that person's change, and as what text. */
type Sides = Record<string, readonly (readonly [string | null, boolean, string | null])[]>;

interface Saved {
  readonly sequence: number;
  /** Path → sha256 of the saved bytes, null for a deletion. Only what differs from the room's base. */
  readonly files: ReadonlyMap<string, string | null>;
  readonly changes: readonly ChangedFile[] | null;
  /** Files the save could not carry (the manifest says so): nothing is known about them. */
  readonly unsupported: readonly string[];
}

interface Found extends Omit<Words, "causeIsReader" | "cleared"> {
  readonly key: string;
  readonly cause: string;
  readonly sides: Sides;
}

interface FindingRow {
  key: string;
  kind: "lines" | "name";
  cause: string;
  cause_file: string;
  effect_file: string;
  symbol: string | null;
  renamed_to: string | null;
  gone: boolean;
  sides: Sides;
  announced_at: Date | null;
  cleared_since: Date | null;
  resolved_at: Date | null;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const ownFiles = (s: Saved) => new Map((s.changes ?? []).filter((c) => !c.context).map((c) => [c.path, c]));

const sidesOf = (files: readonly string[], a: Saved, b: Saved): Sides => {
  const own = [ownFiles(a), ownFiles(b)];
  return Object.fromEntries(
    files.map((f) => [f, [a, b].map((s, i) => [s.files.has(f) ? s.files.get(f)! : "base", own[i]!.has(f), own[i]!.get(f)?.saved ?? null] as const)]),
  );
};

/**
 * What became of a file a side had as its change and no longer lists, its bytes the very same.
 * Landed: the other now starts from those bytes, or holds them without calling them theirs.
 * Unknown: it went somewhere nobody can see (committed and pushed, say), so nothing is judged.
 */
function fate(was: Sides, is: Sides, a: Saved, b: Saved): "landed" | "unknown" | null {
  const own = [ownFiles(a), ownFiles(b)];
  let found: "landed" | null = null;
  for (const f of Object.keys(was)) {
    for (const [i, [bytes, listed, text]] of was[f]!.entries()) {
      if (!listed || is[f]![i]![1] || is[f]![i]![0] !== bytes) continue;
      const other = is[f]![1 - i]!;
      const landed = other[1] ? text !== null && own[1 - i]!.get(f)?.start === text : bytes !== "base" && other[0] === bytes;
      if (!landed) return "unknown";
      found = "landed";
    }
  }
  return found;
}
const sameBytes = (was: Sides, is: Sides) => Object.keys(was).every((f) => was[f]!.every(([bytes], i) => is[f]![i]![0] === bytes));

export interface ConflictsOptions {
  readonly pool: Pool;
  readonly blobRoot: string;
  readonly storage: Storage;
  readonly compare: Comparer;
  readonly quietMs?: number;
  readonly holdMs?: number;
  readonly retryMs?: number;
  readonly budgetBytes?: number;
  readonly cannotMs?: number;
  readonly maxPaths?: number;
  /** Ids and states only. */
  readonly onEvent?: (event: string, payload: Record<string, unknown>) => void;
}

/** Our own words; a parser's message can quote what it read. */
const reasonOf = (error: unknown): string => {
  const { name, message } = error as Error;
  return (name === "Error" ? message : name).slice(0, 100);
};

export class CollabConflicts {
  /** One comparison at a time on the host; companies take turns (turns.ts). */
  private readonly turns = new Turns(1);
  /** Pairs waiting or being compared; the value says one more run is wanted after this one. */
  private readonly work = new Map<string, boolean>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly failures = new Map<string, number>();
  private readonly under = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  readonly budgetBytes: number;

  constructor(private readonly o: ConflictsOptions) {
    this.budgetBytes = o.budgetBytes ?? BUDGET_BYTES;
  }

  /** A snapshot of this room was admitted. Returns at once and never throws. */
  admitted(roomId: string): void {
    this.track(this.pairsOf(roomId).then((pairs) => pairs.forEach((p) => this.schedule(p))));
  }

  /** After a restart: what is uncompared or waiting to be said is found again in the database. */
  async start(): Promise<void> {
    const rooms = await this.o.pool.query<{ id: string }>(
      `SELECT r.id FROM collab_rooms r WHERE r.state = 'open' AND (
         EXISTS (SELECT 1 FROM collab_changes c WHERE c.room_id = r.id)
         OR EXISTS (SELECT 1 FROM collab_pairs p WHERE p.room_id = r.id))`,
    );
    for (const { id } of rooms.rows) this.admitted(id);
  }

  /** Nothing is waiting or running; timers for later words may still be set. */
  async idle(): Promise<void> {
    while (this.under.size > 0) await Promise.allSettled(this.under);
  }

  async close(): Promise<void> {
    this.stop.abort();
    this.turns.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await this.idle();
  }

  private track(work: Promise<unknown>): void {
    const tracked = work
      .catch((error: unknown) => this.o.onEvent?.("conflicts_error", { error: (error as Error).name }))
      .finally(() => this.under.delete(tracked));
    this.under.add(tracked);
  }

  /** Every two who saved in this room and are not one person joined twice. */
  private async pairsOf(room: string): Promise<Pair[]> {
    const res = await this.o.pool.query<{ a: string; b: string; company: string }>(
      `WITH saved AS (
         SELECT p.id, m.user_id FROM collab_rooms r
           JOIN collab_participants p ON p.room_id = r.id
           JOIN pilot_membership_records m ON m.id = p.member_id
          WHERE r.id = $1 AND r.state = 'open' AND EXISTS (SELECT 1 FROM session_snapshots s
                  WHERE s.project_id = r.project_id AND s.session_id = 'pt.' || p.id::text))
       SELECT x.id AS a, y.id AS b, p.organization_id AS company
         FROM saved x JOIN saved y ON x.id < y.id AND x.user_id <> y.user_id
         JOIN collab_rooms r ON r.id = $1
         JOIN pilot_projects p ON p.id = r.pilot_project_id`,
      [room],
    );
    return res.rows.map((r) => ({ room, ...r }));
  }

  private schedule(pair: Pair): void {
    const key = `${pair.room}:${pair.a}:${pair.b}`;
    if (this.stop.signal.aborted) return;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    // Latest only: a pair is in the line once, and reads the newest snapshots when its turn comes.
    if (this.work.has(key)) {
      this.work.set(key, true);
      return;
    }
    this.work.set(key, false);
    this.track(
      (async () => {
        try {
          do {
            this.work.set(key, false);
            const release = await this.turns.take(pair.company, key, this.stop.signal);
            if (release === null) return;
            try {
              this.later(pair, key, await this.evaluate(pair));
              this.failures.delete(key);
            } catch (error) {
              this.failed(pair, key, error);
            } finally {
              release();
            }
          } while (this.work.get(key) === true);
        } finally {
          this.work.delete(key);
        }
      })(),
    );
  }

  private later(pair: Pair, key: string, ms: number | null): void {
    if (ms === null || this.stop.signal.aborted) return;
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => this.schedule(pair), Math.max(50, ms));
    timer.unref();
    this.timers.set(key, timer);
  }

  private failed(pair: Pair, key: string, error: unknown): void {
    if (this.stop.signal.aborted) return;
    const reason = reasonOf(error);
    this.o.onEvent?.("comparison_failed", { roomId: pair.room, reason });
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    this.later(pair, key, Math.min((this.o.retryMs ?? RETRY_MS) * 2 ** (n - 1), MAX_RETRY_MS, this.o.cannotMs ?? CANNOT_MS));
  }

  /** Who of the two may still be told or compared: in the room, a member, with a live device. */
  private async eligible(db: Pool | PoolClient, pair: Pair): Promise<Participant[]> {
    const res = await db.query<Participant>(
      `SELECT p.id, u.display_name AS name, p.state
         FROM collab_participants p
         JOIN collab_rooms r ON r.id = p.room_id AND r.state = 'open'
         JOIN pilot_memberships m ON m.id = p.member_id
         JOIN pilot_devices d ON d.id = p.device_id AND d.revoked_at IS NULL
         JOIN pilot_users u ON u.id = m.user_id AND u.disabled_at IS NULL
        WHERE p.room_id = $1 AND p.id = ANY ($2::uuid[]) AND p.state NOT IN ('left', 'paused')
        ORDER BY p.id`,
      [pair.room, [pair.a, pair.b]],
    );
    return res.rows;
  }

  /** The newest admitted snapshot of one of them, on the room's base, with its change list. */
  private async saved(db: Pool | PoolClient, pair: Pair, participant: string): Promise<Saved | null> {
    const res = await db.query<{
      sequence: string;
      files: { path: string; sha256: string | null }[];
      changes: ChangedFile[] | null;
      unsupported: { path: string }[] | null;
    }>(
      `SELECT s.sequence::text, s.manifest -> 'files' AS files, s.manifest -> 'unsupported' AS unsupported, c.files AS changes
         FROM collab_rooms r
         JOIN LATERAL (SELECT sequence, manifest, base_commit FROM session_snapshots
                        WHERE project_id = r.project_id AND session_id = $3
                        ORDER BY sequence DESC LIMIT 1) s ON s.base_commit = r.base_commit
         LEFT JOIN collab_changes c ON c.room_id = r.id AND c.participant_id = $2 AND c.sequence = s.sequence
        WHERE r.id = $1`,
      [pair.room, participant, wireId.participant(participant)],
    );
    const row = res.rows[0];
    return row === undefined
      ? null
      : {
          sequence: Number(row.sequence),
          files: new Map(row.files.map((f) => [f.path, f.sha256])),
          changes: row.changes,
          unsupported: (row.unsupported ?? []).map((u) => u.path),
        };
  }

  /**
   * Compare the pair if either saved since the last time, then say what is due. Returns how long
   * until something else falls due, or null.
   */
  private async evaluate(pair: Pair): Promise<number | null> {
    const { pool } = this.o;
    const both = await this.eligible(pool, pair);
    if (both.length < 2) {
      await pool.query(
        `UPDATE collab_findings SET resolved_at = now()
          WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND resolved_at IS NULL`,
        [pair.room, pair.a, pair.b],
      );
      return null;
    }
    const a = await this.saved(pool, pair, pair.a);
    const b = await this.saved(pool, pair, pair.b);
    if (a === null || b === null) return null;
    const seen = await pool.query<{ a_sequence: string; b_sequence: string; failure: string | null }>(
      `SELECT a_sequence::text, b_sequence::text, failure FROM collab_pairs
        WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3`,
      [pair.room, pair.a, pair.b],
    );
    const last = seen.rows[0];
    const done = last !== undefined && last.failure === null && Number(last.a_sequence) === a.sequence && Number(last.b_sequence) === b.sequence;
    if (!done) {
      try {
        // A companion that sent no change list cannot be judged: nothing is concluded.
        const why =
          a.changes === null || b.changes === null ? "no list of changes"
          : (await this.o.storage.belowFloor()) ? "disk full"
          : await this.compare(pair, a, b);
        if (why !== null) return await this.notCompared(pair, a, b, why);
      } catch (error) {
        await this.notCompared(pair, a, b, reasonOf(error));
        throw error;
      }
    }
    return this.say(pair);
  }

  /** One line to each of the two, naming the other. */
  private async tellBoth(db: PoolClient, pair: Pair, both: Participant[], id: string, state: string, words: (teammate: string, reader: Participant) => string): Promise<void> {
    const room = await db.query<{ revision: string }>("SELECT revision FROM collab_rooms WHERE id = $1", [pair.room]);
    for (const reader of both) {
      await appendEvent(db, pair.room, {
        type: "finding.updated",
        audience: { kind: "participants", participantIds: [reader.id] },
        subjectRef: `finding:${id}`,
        revision: Number(room.rows[0]?.revision ?? 0),
        summary: words(both.find((p) => p !== reader)!.name, reader),
        payload: { findingId: id, state },
      });
    }
  }

  /**
   * The pair was looked at and left: said on its row, no finding touched, and after a while said to
   * the two, once. Returns how long until then, or null.
   */
  private async notCompared(pair: Pair, a: Saved, b: Saved, reason: string): Promise<number | null> {
    const ids = [pair.room, pair.a, pair.b] as const;
    return withRoomLock(this.o.pool, pair.room, null, async (db) => {
      const res = await db.query<{ told: boolean; left_ms: string }>(
        `INSERT INTO collab_pairs (room_id, participant_a, participant_b, a_sequence, b_sequence, failure, failing_since)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (room_id, participant_a, participant_b) DO UPDATE
           SET a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, failure = excluded.failure,
               checked_at = now(), failing_since = coalesce(collab_pairs.failing_since, now())
         WHERE collab_pairs.a_sequence <= excluded.a_sequence AND collab_pairs.b_sequence <= excluded.b_sequence
         RETURNING told_at IS NOT NULL AS told,
           ceil(extract(epoch FROM failing_since + $7 * interval '1 millisecond' - now()) * 1000)::text AS left_ms`,
        [...ids, a.sequence, b.sequence, reason, this.o.cannotMs ?? CANNOT_MS],
      );
      const row = res.rows[0];
      if (row === undefined || row.told) return null;
      if (Number(row.left_ms) > 0) return Number(row.left_ms);
      const both = await this.eligible(db, pair);
      // Work that is finished no longer moves: its list may have expired, and nobody can send one.
      if (both.length < 2 || both.some((p) => p.state === "finished")) return null;
      const why = WHY[reason] ?? "the comparing service is not working";
      await this.tellBoth(db, pair, both, `cf_${hash([...ids, "cannot"]).slice(0, 16)}`, "cannot_compare", (teammate) =>
        `Cocurrent cannot compare your work with ${quoted(teammate, 40)}'s (${why}). Clashes between you will not be told.`,
      );
      await db.query("UPDATE collab_pairs SET told_at = now() WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3", [...ids]);
      return null;
    });
  }

  /**
   * Per path, the newest version both once had as their own change: a true common ancestor, however
   * it got from one to the other (a hand-off, a patch, a copy, either line ending).
   */
  private async common(pair: Pair, paths: readonly string[]): Promise<Map<string, { saved: string; files: readonly string[] }>> {
    const res = await this.o.pool.query<{ path: string; saved: string; a: string; b: string }>(
      `SELECT DISTINCT ON (x.path) x.path, x.saved, x.file AS a, y.file AS b
         FROM collab_versions x
         JOIN collab_versions y ON y.room_id = x.room_id AND y.participant_id = $3 AND y.path = x.path AND y.saved = x.saved
        WHERE x.room_id = $1 AND x.participant_id = $2 AND x.path = ANY ($4::text[])
        ORDER BY x.path, greatest(x.seen_at, y.seen_at) DESC, x.saved`,
      [pair.room, pair.a, pair.b, paths],
    );
    return new Map(res.rows.map((r) => [r.path, { saved: r.saved, files: [r.a, r.b] }]));
  }

  /** Why the pair was not compared, or null when it was. */
  private async compare(pair: Pair, a: Saved, b: Saved): Promise<string | null> {
    const res = await this.o.pool.query<{ ws: string }>("SELECT project_id AS ws FROM collab_rooms WHERE id = $1", [pair.room]);
    const dir = roomBlobDir(this.o.blobRoot, res.rows[0]!.ws);
    // Not "back at the starting version": a file a save could not carry is not judged at all.
    const leftOut = new Set<string>([...a.unsupported, ...b.unsupported]);
    // Only what an admitted manifest holds is looked at: a list may name anything.
    const listed = (s: Saved, changed: ReadonlyMap<string, ChangedFile>) => {
      const files: (readonly [string, string | null])[] = [];
      for (const path of changed.keys()) {
        if (GENERATED.test(path) || leftOut.has(path)) continue;
        const sha = s.files.get(path);
        // Not in the manifest: the saved file is back at the room's base, which the server has not.
        if (sha === undefined) leftOut.add(path);
        else files.push([path, sha]);
      }
      return files;
    };
    const [mine, theirs] = [ownFiles(a), ownFiles(b)];
    const [savedA, savedB] = [listed(a, mine), listed(b, theirs)];
    // Before anything is looked up or read: how many files, and how many bytes.
    if (new Set([...savedA, ...savedB].map(([path]) => path)).size > (this.o.maxPaths ?? MAX_PATHS)) return "too large to compare";
    const inB = new Set(savedB.map(([path]) => path));
    const common = await this.common(pair, savedA.map(([path]) => path).filter((path) => inB.has(path)));
    const everyStart = [...(a.changes ?? []), ...(b.changes ?? [])].map((c) => c.start);
    const everySaved = [...savedA, ...savedB].map(([, bytes]) => bytes);
    const everyCommon = [...common.values()].flatMap((c) => c.files);
    const { total, stored } = await measure(dir, [...everyStart, ...everySaved, ...everyCommon].filter((name) => name !== null));
    if (total > this.budgetBytes) return "too large to compare";
    // Two starts for one file, where the two never had one version: the older change can be moved
    // onto the newer one, if we know which is which.
    const older = new Map<string, { side: Side; start: string; onto: string }>();
    for (const [path, bytesA] of savedA) {
      const bytesB = savedB.find(([p]) => p === path)?.[1];
      const [fileA, fileB] = [mine.get(path)!, theirs.get(path)];
      if (bytesB === undefined || common.has(path) || fileA.start === fileB!.start) continue;
      const known = bytesA !== null && bytesB !== null && fileA.start !== null && fileB!.start !== null && fileA.at !== undefined && fileB!.at !== undefined;
      if (!known || fileA.at === fileB!.at) leftOut.add(path);
      else if (fileA.at! < fileB!.at!) older.set(path, { side: "a", start: fileA.start!, onto: fileB!.start! });
      else older.set(path, { side: "b", start: fileB!.start!, onto: fileA.start! });
    }
    const wanted = new Set([...savedA, ...savedB].map(([path]) => path));
    const starts = [...new Map([...(a.changes ?? []), ...(b.changes ?? [])].map((c) => [c.path, c]))]
      .filter(([path, c]) => !leftOut.has(path) && !common.has(path) && (c.context === true ? /(^|\/)go\.mod$/.test(path) : wanted.has(path)))
      .flatMap(([path, c]) => {
        const start = older.get(path)?.onto ?? c.start;
        return start === null ? [] : [[path, start] as const];
      });
    // One version under many names is read once.
    const texts = new Map<string, Promise<string | null>>();
    const read = (sha: string): Promise<string | null> => {
      let text = texts.get(sha);
      if (text === undefined) {
        // One that was not there to be measured is left out of this round, though it may be by now.
        // CRLF is read as LF, on every side: the starting versions arrive that way (changes.mjs).
        text = stored.has(sha) ? readFile(join(dir, sha), "utf8").then((t) => t.replaceAll("\r\n", "\n"), () => null) : Promise.resolve(null);
        texts.set(sha, text);
      }
      return text;
    };
    const originals: Record<string, string> = {};
    /** Sides still at the common version: they have changed nothing since, so there is no clash. */
    const still = { a: new Set<string>(), b: new Set<string>() };
    for (const [path, version] of common) {
      const text = (await read(version.files[0]!)) ?? (await read(version.files[1]!));
      if (text === null) {
        leftOut.add(path);
        continue;
      }
      originals[path] = text;
      for (const [side, saved] of [["a", savedA], ["b", savedB]] as const) {
        const bytes = saved.find(([p]) => p === path)![1];
        const now = bytes === null ? null : await read(bytes);
        if (now !== null && createHash("sha256").update(now).digest("hex") === version.saved) still[side].add(path);
      }
    }
    for (const [path, sha] of starts) {
      const text = await read(sha);
      // Refused or never sent: without it the path cannot be judged.
      if (text === null) leftOut.add(path);
      else originals[path] = text;
    }
    const side = async (saved: readonly (readonly [string, string | null])[], unchanged: ReadonlySet<string>) => {
      const files: Record<string, string | null> = {};
      for (const [path, sha] of saved) {
        if (leftOut.has(path) || unchanged.has(path)) continue;
        const text = sha === null ? null : await read(sha);
        if (sha !== null && text === null) leftOut.add(path);
        else files[path] = text;
      }
      return files;
    };
    const [sentA, sentB] = [await side(savedA, still.a), await side(savedB, still.b)];
    const rebase: NonNullable<CompareInput["rebase"]>[number][] = [];
    for (const [path, o] of older) {
      const from = await read(o.start);
      if (from === null || originals[path] === undefined) leftOut.add(path);
      else rebase.push({ path, side: o.side, from });
    }
    const input: CompareInput = { originals, a: sentA, b: sentB, ...(rebase.length === 0 ? {} : { rebase: rebase.filter((r) => !leftOut.has(r.path)) }) };
    for (const path of leftOut) {
      delete (input.a as Record<string, unknown>)[path];
      delete (input.b as Record<string, unknown>)[path];
    }
    const nothing = Object.keys(input.a).length === 0 || Object.keys(input.b).length === 0;
    const result = nothing ? { findings: [], unparsed: [], leftOut: [], truncated: false } : await this.o.compare.compare(input, this.stop.signal);
    for (const path of result.leftOut) leftOut.add(path);
    const unjudged = new Set([...leftOut, ...result.unparsed.map((u) => u.file)]);
    // A cut answer may lack anything: then no finding's files count as judged.
    await this.record(pair, a, b, this.named(pair, a, b, result.findings), result.truncated ? null : unjudged, [...leftOut]);
    return null;
  }

  /** The finder's answer as findings with identities of our own: one per place or gone name. */
  private named(pair: Pair, a: Saved, b: Saved, findings: readonly CompareFinding[]): Found[] {
    const who = (s: Side) => (s === "a" ? pair.a : pair.b);
    const out: Found[] = [];
    for (const f of findings) {
      if (f.kind === "text_conflict") {
        const symbol = findings.find((s) => s.kind === "same_symbol_edit" && s.causeFile === f.causeFile)?.symbol ?? null;
        out.push({
          key: JSON.stringify(["lines", f.causeFile]), kind: "lines", cause: who(f.causeSide),
          causeFile: f.causeFile, effectFile: f.effectFile, symbol, renamedTo: null, gone: f.gone,
          sides: sidesOf([f.causeFile], a, b),
        });
      } else if (f.kind === "api_break" && f.gone && f.symbol !== undefined && !(f.symbol.includes(".") && /\.(pyi?|go)$/.test(f.causeFile))) {
        // Not a method: without the receiver's type, another value's method of that name reads the same.
        out.push({
          key: JSON.stringify(["name", who(f.causeSide), f.causeFile, f.symbol, f.effectFile]), kind: "name", cause: who(f.causeSide),
          causeFile: f.causeFile, effectFile: f.effectFile, symbol: f.symbol, renamedTo: f.renamedTo ?? null, gone: true,
          sides: sidesOf([f.causeFile, f.effectFile], a, b),
        });
      }
    }
    return out;
  }

  private async record(pair: Pair, a: Saved, b: Saved, found: Found[], unjudged: Set<string> | null, leftOut: string[]): Promise<void> {
    const ids = [pair.room, pair.a, pair.b] as const;
    await withRoomLock(this.o.pool, pair.room, null, async (db) => {
      const before = await db.query<{ told: boolean }>(
        "SELECT told_at IS NOT NULL AS told FROM collab_pairs WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3",
        [...ids],
      );
      // An older comparison that ends late writes nothing.
      const newest = await db.query(
        `INSERT INTO collab_pairs (room_id, participant_a, participant_b, a_sequence, b_sequence, left_out)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (room_id, participant_a, participant_b) DO UPDATE
           SET a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, left_out = excluded.left_out,
               checked_at = now(), failure = NULL, failing_since = NULL, told_at = NULL
         WHERE collab_pairs.a_sequence <= excluded.a_sequence AND collab_pairs.b_sequence <= excluded.b_sequence`,
        [...ids, a.sequence, b.sequence, leftOut],
      );
      if (newest.rowCount === 0) return;
      const both = before.rows[0]?.told === true ? await this.eligible(db, pair) : [];
      if (both.length === 2) {
        await this.tellBoth(db, pair, both, `cf_${hash([...ids, "cannot"]).slice(0, 16)}`, "comparing", (teammate) =>
          `Cocurrent is comparing your work with ${quoted(teammate, 40)}'s again.`,
        );
      }
      for (const f of found) {
        await db.query(
          `INSERT INTO collab_findings AS old
             (room_id, participant_a, participant_b, key, kind, cause, cause_file, effect_file, symbol,
              renamed_to, gone, a_sequence, b_sequence, sides)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (room_id, participant_a, participant_b, key) DO UPDATE
             SET symbol = excluded.symbol, renamed_to = excluded.renamed_to, gone = excluded.gone,
                 a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, sides = excluded.sides,
                 unjudged = false, cleared_since = NULL, resolved_at = NULL,
                 -- One that had been cleared is a new occurrence, to be said again.
                 first_seen = CASE WHEN old.resolved_at IS NULL THEN old.first_seen ELSE now() END,
                 announced_at = CASE WHEN old.resolved_at IS NULL THEN old.announced_at END`,
          [...ids, f.key, f.kind, f.cause, f.causeFile, f.effectFile, f.symbol, f.renamedTo, f.gone, a.sequence, b.sequence, JSON.stringify(f.sides)],
        );
      }
      const open = await db.query<FindingRow>(
        `SELECT * FROM collab_findings
          WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND resolved_at IS NULL
            AND NOT (key = ANY ($4))`,
        [...ids, found.map((f) => f.key)],
      );
      for (const row of open.rows) {
        const files = row.kind === "lines" ? [row.cause_file] : [row.cause_file, row.effect_file];
        const now = sidesOf(files, a, b);
        const became = fate(row.sides, now, a, b);
        // A gone name that landed is still called: the other's code is now broken, not fixed.
        const gone = became === "landed" && row.kind === "name" ? "unknown" : became;
        // Not found again, but nothing shows it was put right: silence clears nothing.
        if (unjudged === null || files.some((f) => unjudged.has(f)) || gone === "unknown") {
          await db.query(
            `UPDATE collab_findings SET unjudged = true, cleared_since = NULL
              WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4`,
            [...ids, row.key],
          );
        } else if (row.announced_at === null && gone === null && sameBytes(row.sides, now)) {
          // Held means found by every comparison: this one did not.
          await db.query(
            "UPDATE collab_findings SET unjudged = true WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4",
            [...ids, row.key],
          );
        } else if (gone === "landed" || !sameBytes(row.sides, now)) {
          await db.query(
            row.announced_at === null
              ? "DELETE FROM collab_findings WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4"
              : `UPDATE collab_findings SET unjudged = false, cleared_since = coalesce(cleared_since, now())
                  WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4`,
            [...ids, row.key],
          );
        }
      }
    });
  }

  /**
   * Say what has held: both have saved nothing for the quiet time, or it has stood in every
   * comparison for the longer one. Under the room lock, so whoever left or lost a device in the
   * meantime is told nothing.
   */
  private async say(pair: Pair): Promise<number | null> {
    const quiet = this.o.quietMs ?? QUIET_MS;
    const holdFor = this.o.holdMs ?? HOLD_MS;
    const ids = [pair.room, pair.a, pair.b] as const;
    return withRoomLock(this.o.pool, pair.room, null, async (db) => {
      const both = await this.eligible(db, pair);
      if (both.length < 2) return null;
      const res = await db.query<FindingRow & { quiet_in: string; held_in: string }>(
        `SELECT f.*,
                (SELECT ceil(extract(epoch FROM max(s.admitted_at) + $4 * interval '1 millisecond' - now()) * 1000)
                   FROM session_snapshots s WHERE s.project_id = r.project_id AND s.session_id = ANY ($6))::text AS quiet_in,
                ceil(extract(epoch FROM coalesce(f.cleared_since, f.first_seen) + $5 * interval '1 millisecond' - now()) * 1000)::text AS held_in
           FROM collab_findings f JOIN collab_rooms r ON r.id = f.room_id
          WHERE f.room_id = $1 AND f.participant_a = $2 AND f.participant_b = $3 AND f.resolved_at IS NULL
            AND NOT f.unjudged AND (f.announced_at IS NULL OR f.cleared_since IS NOT NULL)
          ORDER BY f.first_seen, f.key`,
        [...ids, quiet, holdFor, [wireId.participant(pair.a), wireId.participant(pair.b)]],
      );
      let next: number | null = null;
      const due: FindingRow[] = [];
      for (const row of res.rows) {
        const wait = Math.min(Number(row.quiet_in), Number(row.held_in));
        if (wait > 0) next = Math.min(next ?? wait, wait);
        else due.push(row);
      }
      for (const row of due.slice(0, NOTICES)) {
        const cleared = row.cleared_since !== null;
        await this.tellBoth(db, pair, both, `cf_${hash([...ids, row.key]).slice(0, 16)}`, cleared ? "cleared" : "open", (teammate, reader) =>
          notice(
            {
              kind: row.kind, causeIsReader: row.cause === reader.id, causeFile: row.cause_file,
              effectFile: row.effect_file, symbol: row.symbol, renamedTo: row.renamed_to, gone: row.gone, cleared,
            },
            teammate,
          ),
        );
      }
      const rest = due.slice(NOTICES);
      for (const cleared of [false, true]) {
        const count = rest.filter((r) => (r.cleared_since !== null) === cleared).length;
        if (count === 0) continue;
        const files = rest.filter((r) => (r.cleared_since !== null) === cleared).map((r) => r.cause_file);
        await this.tellBoth(db, pair, both, `cf_${hash([...ids, "more", cleared, rest.map((r) => r.key)]).slice(0, 16)}`, cleared ? "cleared" : "open", (teammate) =>
          andMore(count, cleared, teammate, files),
        );
      }
      for (const row of due) {
        await db.query(
          `UPDATE collab_findings SET ${row.cleared_since === null ? "announced_at" : "resolved_at"} = now()
            WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4`,
          [...ids, row.key],
        );
      }
      return next;
    });
  }
}
