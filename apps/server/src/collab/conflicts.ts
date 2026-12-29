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
 * The server holds no repository. A companion says which saved files are its person's own change
 * and sends the version each started from; a path the two started differently from is left out.
 * A finding is said only once it has held (both quiet, or two minutes), and cleared only by a newer
 * comparison in which its files have changed. A comparison that fails clears and says nothing.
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

/** The bytes these versions would take together, each name looked at once. */
async function totalBytes(dir: string, shas: readonly string[]): Promise<number> {
  const sizes = new Map<string, number>();
  let total = 0;
  for (const sha of shas) {
    let size = sizes.get(sha);
    if (size === undefined) sizes.set(sha, (size = (await sizeOf(dir, sha)) ?? 0));
    total += size;
  }
  return total;
}
export const QUIET_MS = 30_000;
export const HOLD_MS = 120_000;
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 300_000;
/** The events table's and the wire's limit for a notice. */
const SUMMARY = 240;
/** Written by tools: two sides of one always differ, and nobody resolves them by hand. */
const GENERATED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock)$|\.min\.(js|css)$/;

export interface ChangedFile {
  readonly path: string;
  /** SHA-256 of the version the person started from; null when the file did not exist. */
  readonly start: string | null;
  /** Only read (a go.mod), not a change of theirs. */
  readonly context?: boolean;
}

const safePath = (p: unknown): p is string =>
  typeof p === "string" && p.length <= 1_024 && !p.startsWith("/") && !/[\0\\]/.test(p) &&
  p.split("/").every((s) => s !== "" && s !== "." && s !== "..") && !isTransportExcludedPath(p);

/** The two routes a companion adds for comparing. A refusal here never blocks its saves. */
export function registerConflictRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; blobRoot: string; storage: Storage; budgetBytes?: number | undefined },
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
        !files.every((f) => safePath(f?.path) && (f.start === null || (typeof f.start === "string" && SHA256.test(f.start))))
      ) {
        throw invalid("changes are a sequence and a list of repository paths with their starting version");
      }
      const { participant, room } = await roomParticipant(pool, actor, req.params.roomId, true);
      if (ended(participant.state)) throw finishedRefusal();
      const starts = files.flatMap((f) => (f.start === null ? [] : [f.start]));
      if ((await totalBytes(roomBlobDir(blobRoot, room.project_id), starts)) > budget) {
        throw refuse("PAYLOAD_TOO_LARGE", "CHANGES_TOO_LARGE", "these changes are too large to compare");
      }
      const kept = files.map(({ path, start, context }) => ({ path, start, ...(context === true ? { context } : {}) }));
      await withRoomLock(pool, room.id, actor.userId, async (db) => {
        await db.query(
          `INSERT INTO collab_changes (room_id, participant_id, sequence, files) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (room_id, participant_id, sequence) DO UPDATE SET files = excluded.files, updated_at = now()`,
          [room.id, participant.id, String(body.sequence), JSON.stringify(kept)],
        );
        // Lists older than the newest admitted snapshot are never read again.
        await db.query(
          `DELETE FROM collab_changes WHERE room_id = $1 AND participant_id = $2 AND sequence <
             (SELECT coalesce(max(sequence), 0) FROM session_snapshots WHERE project_id = $3 AND session_id = $4)`,
          [room.id, participant.id, room.project_id, wireId.participant(participant.id)],
        );
      });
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
}

interface Saved {
  readonly sequence: number;
  /** Path → sha256 of the saved bytes, null for a deletion. Only what differs from the room's base. */
  readonly files: ReadonlyMap<string, string | null>;
  readonly changes: readonly ChangedFile[] | null;
}

interface Found extends Omit<Words, "causeIsReader" | "cleared"> {
  readonly key: string;
  readonly cause: string;
  readonly content: string;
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
  content: string;
  announced_at: Date | null;
  cleared_since: Date | null;
  resolved_at: Date | null;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Path → starting version of what the person changed. */
const ownStarts = (s: Saved) => new Map((s.changes ?? []).filter((c) => !c.context).map((c) => [c.path, c.start]));

/** Of the saved bytes of these files on both sides: unchanged means nobody has fixed anything. */
const contentOf = (files: readonly string[], a: Saved, b: Saved) =>
  hash(files.map((f) => [a, b].map((s) => (s.files.has(f) ? s.files.get(f) : "base"))));

export interface ConflictsOptions {
  readonly pool: Pool;
  readonly blobRoot: string;
  readonly storage: Storage;
  readonly compare: Comparer;
  readonly quietMs?: number;
  readonly holdMs?: number;
  readonly retryMs?: number;
  readonly budgetBytes?: number;
  /** Ids and states only. */
  readonly onEvent?: (event: string, payload: Record<string, unknown>) => void;
}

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
      "SELECT DISTINCT r.id FROM collab_rooms r JOIN collab_changes c ON c.room_id = r.id WHERE r.state = 'open'",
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

  private async pairsOf(room: string): Promise<Pair[]> {
    const res = await this.o.pool.query<{ a: string; b: string; company: string }>(
      `SELECT x.participant_id AS a, y.participant_id AS b, p.organization_id AS company
         FROM (SELECT DISTINCT participant_id FROM collab_changes WHERE room_id = $1) x
         JOIN (SELECT DISTINCT participant_id FROM collab_changes WHERE room_id = $1) y
           ON x.participant_id < y.participant_id
         JOIN collab_rooms r ON r.id = $1 AND r.state = 'open'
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
              await this.failed(pair, key, error);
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

  private async failed(pair: Pair, key: string, error: unknown): Promise<void> {
    if (this.stop.signal.aborted) return;
    const reason = (error as Error).message.slice(0, 100);
    this.o.onEvent?.("comparison_failed", { roomId: pair.room, reason });
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    this.later(pair, key, Math.min((this.o.retryMs ?? RETRY_MS) * 2 ** (n - 1), MAX_RETRY_MS));
    await this.o.pool
      .query("UPDATE collab_pairs SET failure = $4 WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3", [pair.room, pair.a, pair.b, reason])
      .catch(() => undefined);
  }

  /** Who of the two may still be told or compared: in the room, a member, with a live device. */
  private async eligible(db: Pool | PoolClient, pair: Pair): Promise<Participant[]> {
    const res = await db.query<Participant>(
      `SELECT p.id, u.display_name AS name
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
    }>(
      `SELECT s.sequence::text, s.manifest -> 'files' AS files, c.files AS changes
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
      // A companion that sent no change list cannot be judged: nothing is concluded.
      if (a.changes === null || b.changes === null) {
        await this.notCompared(pair, a, b, "no list of changes");
        return null;
      }
      if (await this.o.storage.belowFloor()) throw new Error("the disk is nearly full");
      if (!(await this.compare(pair, a, b))) return null;
    }
    return this.say(pair);
  }

  /** The pair was looked at and left: said on its row, and no finding is touched. */
  private async notCompared(pair: Pair, a: Saved, b: Saved, reason: string): Promise<void> {
    await this.o.pool.query(
      `INSERT INTO collab_pairs (room_id, participant_a, participant_b, a_sequence, b_sequence, failure)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (room_id, participant_a, participant_b) DO UPDATE
         SET a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, failure = excluded.failure, checked_at = now()
       WHERE collab_pairs.a_sequence <= excluded.a_sequence AND collab_pairs.b_sequence <= excluded.b_sequence`,
      [pair.room, pair.a, pair.b, a.sequence, b.sequence, reason],
    );
  }

  /** False when the pair was not compared. */
  private async compare(pair: Pair, a: Saved, b: Saved): Promise<boolean> {
    const res = await this.o.pool.query<{ ws: string }>("SELECT project_id AS ws FROM collab_rooms WHERE id = $1", [pair.room]);
    const dir = roomBlobDir(this.o.blobRoot, res.rows[0]!.ws);
    const leftOut = new Set<string>();
    const [mine, theirs] = [ownStarts(a), ownStarts(b)];
    for (const [path, start] of mine) if (theirs.has(path) && theirs.get(path) !== start) leftOut.add(path);
    // Only what an admitted manifest holds is looked at: a list may name anything.
    const listed = (s: Saved, changed: Map<string, string | null>) => {
      const files: (readonly [string, string | null])[] = [];
      for (const path of changed.keys()) {
        if (leftOut.has(path) || GENERATED.test(path)) continue;
        const sha = s.files.get(path);
        // Not in the manifest: the saved file is back at the room's base, which the server has not.
        if (sha === undefined) leftOut.add(path);
        else files.push([path, sha]);
      }
      return files;
    };
    const [savedA, savedB] = [listed(a, mine), listed(b, theirs)];
    const wanted = new Set([...savedA, ...savedB].map(([path]) => path));
    const starts = [...new Map([...(a.changes ?? []), ...(b.changes ?? [])].map((c) => [c.path, c]))]
      .filter(([path, c]) => !leftOut.has(path) && (c.context === true ? /(^|\/)go\.mod$/.test(path) : wanted.has(path)))
      .flatMap(([path, c]) => (c.start === null ? [] : [[path, c.start] as const]));
    const shas = [...starts, ...savedA, ...savedB].flatMap(([, sha]) => (sha === null ? [] : [sha]));
    if ((await totalBytes(dir, shas)) > this.budgetBytes) {
      await this.notCompared(pair, a, b, "too large to compare");
      return false;
    }
    // One version under many names is read once.
    const texts = new Map<string, Promise<string | null>>();
    const read = (sha: string): Promise<string | null> => {
      let text = texts.get(sha);
      if (text === undefined) {
        text = SHA256.test(sha) ? readFile(join(dir, sha), "utf8").catch(() => null) : Promise.resolve(null);
        texts.set(sha, text);
      }
      return text;
    };
    const originals: Record<string, string> = {};
    for (const [path, sha] of starts) {
      const text = await read(sha);
      // Refused or never sent: without it the path cannot be judged.
      if (text === null) leftOut.add(path);
      else originals[path] = text;
    }
    const side = async (saved: readonly (readonly [string, string | null])[]) => {
      const files: Record<string, string | null> = {};
      for (const [path, sha] of saved) {
        if (leftOut.has(path)) continue;
        const text = sha === null ? null : await read(sha);
        if (sha !== null && text === null) leftOut.add(path);
        else files[path] = text;
      }
      return files;
    };
    const input: CompareInput = { originals, a: await side(savedA), b: await side(savedB) };
    for (const path of leftOut) {
      delete (input.a as Record<string, unknown>)[path];
      delete (input.b as Record<string, unknown>)[path];
    }
    const nothing = Object.keys(input.a).length === 0 || Object.keys(input.b).length === 0;
    const result = nothing ? { findings: [], unparsed: [] } : await this.o.compare.compare(input, this.stop.signal);
    const unjudged = new Set([...leftOut, ...result.unparsed.map((u) => u.file)]);
    await this.record(pair, a, b, this.named(pair, a, b, result.findings), unjudged, [...leftOut]);
    return true;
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
          content: contentOf([f.causeFile], a, b),
        });
      } else if (f.kind === "api_break" && f.gone && f.symbol !== undefined) {
        out.push({
          key: JSON.stringify(["name", who(f.causeSide), f.causeFile, f.symbol, f.effectFile]), kind: "name", cause: who(f.causeSide),
          causeFile: f.causeFile, effectFile: f.effectFile, symbol: f.symbol, renamedTo: f.renamedTo ?? null, gone: true,
          content: contentOf([f.causeFile, f.effectFile], a, b),
        });
      }
    }
    return out;
  }

  private async record(pair: Pair, a: Saved, b: Saved, found: Found[], unjudged: Set<string>, leftOut: string[]): Promise<void> {
    const ids = [pair.room, pair.a, pair.b] as const;
    await withRoomLock(this.o.pool, pair.room, null, async (db) => {
      // An older comparison that ends late writes nothing.
      const newest = await db.query(
        `INSERT INTO collab_pairs (room_id, participant_a, participant_b, a_sequence, b_sequence, left_out)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (room_id, participant_a, participant_b) DO UPDATE
           SET a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, left_out = excluded.left_out,
               checked_at = now(), failure = NULL
         WHERE collab_pairs.a_sequence <= excluded.a_sequence AND collab_pairs.b_sequence <= excluded.b_sequence`,
        [...ids, a.sequence, b.sequence, leftOut],
      );
      if (newest.rowCount === 0) return;
      for (const f of found) {
        await db.query(
          `INSERT INTO collab_findings AS old
             (room_id, participant_a, participant_b, key, kind, cause, cause_file, effect_file, symbol,
              renamed_to, gone, a_sequence, b_sequence, content)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (room_id, participant_a, participant_b, key) DO UPDATE
             SET symbol = excluded.symbol, renamed_to = excluded.renamed_to, gone = excluded.gone,
                 a_sequence = excluded.a_sequence, b_sequence = excluded.b_sequence, content = excluded.content,
                 cleared_since = NULL, resolved_at = NULL,
                 -- One that had been cleared is a new occurrence, to be said again.
                 first_seen = CASE WHEN old.resolved_at IS NULL THEN old.first_seen ELSE now() END,
                 announced_at = CASE WHEN old.resolved_at IS NULL THEN old.announced_at END`,
          [...ids, f.key, f.kind, f.cause, f.causeFile, f.effectFile, f.symbol, f.renamedTo, f.gone, a.sequence, b.sequence, f.content],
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
        // Not found again, but nothing shows it was put right: silence clears nothing.
        if (files.some((f) => unjudged.has(f)) || contentOf(files, a, b) === row.content) continue;
        await db.query(
          row.announced_at === null
            ? "DELETE FROM collab_findings WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4"
            : `UPDATE collab_findings SET cleared_since = coalesce(cleared_since, now())
                WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4`,
          [...ids, row.key],
        );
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
      const res = await db.query<FindingRow & { revision: string; quiet_in: string; held_in: string }>(
        `SELECT f.*, r.revision,
                (SELECT ceil(extract(epoch FROM max(s.admitted_at) + $4 * interval '1 millisecond' - now()) * 1000)
                   FROM session_snapshots s WHERE s.project_id = r.project_id AND s.session_id = ANY ($6))::text AS quiet_in,
                ceil(extract(epoch FROM coalesce(f.cleared_since, f.first_seen) + $5 * interval '1 millisecond' - now()) * 1000)::text AS held_in
           FROM collab_findings f JOIN collab_rooms r ON r.id = f.room_id
          WHERE f.room_id = $1 AND f.participant_a = $2 AND f.participant_b = $3 AND f.resolved_at IS NULL
            AND (f.announced_at IS NULL OR f.cleared_since IS NOT NULL)
          ORDER BY f.first_seen, f.key`,
        [...ids, quiet, holdFor, [wireId.participant(pair.a), wireId.participant(pair.b)]],
      );
      let next: number | null = null;
      for (const row of res.rows) {
        const due = Math.min(Number(row.quiet_in), Number(row.held_in));
        if (due > 0) {
          next = Math.min(next ?? due, due);
          continue;
        }
        const cleared = row.cleared_since !== null;
        const id = `cf_${hash([...ids, row.key]).slice(0, 16)}`;
        for (const reader of both) {
          const teammate = both.find((p) => p !== reader)!;
          await appendEvent(db, pair.room, {
            type: "finding.updated",
            audience: { kind: "participants", participantIds: [reader.id] },
            subjectRef: `finding:${id}`,
            revision: Number(row.revision),
            summary: notice(
              {
                kind: row.kind, causeIsReader: row.cause === reader.id, causeFile: row.cause_file,
                effectFile: row.effect_file, symbol: row.symbol, renamedTo: row.renamed_to, gone: row.gone, cleared,
              },
              teammate.name,
            ),
            payload: { findingId: id, state: cleared ? "cleared" : "open" },
          });
        }
        await db.query(
          `UPDATE collab_findings SET ${cleared ? "resolved_at" : "announced_at"} = now()
            WHERE room_id = $1 AND participant_a = $2 AND participant_b = $3 AND key = $4`,
          [...ids, row.key],
        );
      }
      return next;
    });
  }
}
