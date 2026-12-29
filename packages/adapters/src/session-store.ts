/**
 * Serialized per-native-session output (docs/mcp-collaboration/PLAN.md §7.4; ACCEPTANCE A21-A23,
 * A49, A50, A58, A59). Fixes D4.
 *
 * Two private files per (binding, native session), outside any worktree or Git directory:
 *   lease.sqlite  holds only the OUTPUT LEASE: an open `BEGIN IMMEDIATE` transaction whose SQLite
 *                 write lock is held for the whole critical section and released by the operating
 *                 system however the holder exits. Elapsed time never permits a takeover.
 *   state.sqlite  the committed output C and at most one pending output INTENT P, each
 *                 (gen, V, bundleHash, fence, cursor, kind, uncertain, confirmedCursor), plus the
 *                 binding identity.
 *
 * Critical section, under the lease: recover a pending intent (its output may already have
 * happened, so it is promoted to C with `uncertain`), compare the prefetched delivery and refetch
 * when it is older, incomparable or at a stale cursor, record the intent durably, write ALL stdout
 * bytes, record completion. The fenced server report is best effort and comes after the lease.
 *
 * Two safety rules came out of the M5 review (PLAN §7.4 G6, G7):
 *  - Event progress (`confirmedCursor`) advances only with a COMPLETED output. An uncertain output
 *    raises the context high-water mark but never the progress, so its notices are re-read.
 *  - A prefetched reply's binding identity never erases durable state; a differing identity is
 *    decided by a fresh read under the lease, and a discard commits only with the next intent.
 *
 * The guarantee is at-least-once, non-regressing CONNECTOR output within one recovery generation.
 * It is not exactly-once delivery and never proof that the client injected the text or that a
 * model read it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeliveryVector, SessionDelivery, SessionOutputReport } from "@cocurrent/contracts";

export type OutputKind = "full" | "receipt" | "reset";

export interface OutputRecord {
  readonly gen: number;
  readonly vector: DeliveryVector;
  readonly bundleHash: string;
  readonly fence: number;
  /** This output's page end: its intended event progress, and what the server report carries. */
  readonly cursor: number;
  readonly kind: OutputKind;
  readonly uncertain: boolean;
  readonly reason: string | null;
  /**
   * Event progress confirmed by the last COMPLETED output: every relevant event up to it was
   * written by a finished output (or subsumed by its full state). Null when nothing completed yet.
   * Reads start here, never at an uncertain output's cursor.
   */
  readonly confirmedCursor: number | null;
}

/** Gate names of the M0 process harness. Production passes no checkpoint. */
export type CheckpointName =
  | "prefetched"
  | "lease-acquired"
  | "intent-committed"
  | "stdout-written"
  | "completion-committed"
  | "lease-released"
  | "after-report";

export type Checkpoint = (name: CheckpointName) => Promise<void> | void;

/** Event-specific lease wait bounds (PLAN §7.4 step 12). */
export const LEASE_WAIT_MS = Object.freeze({
  PreToolUse: 2_000,
  SessionStart: 5_000,
  UserPromptSubmit: 7_000,
  context: 5_000,
});

export function vectorOrder(
  a: DeliveryVector,
  b: DeliveryVector,
): "newer" | "equal" | "older" | "incomparable" {
  const keys = ["memberGeneration", "contextRevision", "specRevision", "roomRevision"] as const;
  const ahead = keys.some((k) => a[k] > b[k]);
  const behind = keys.some((k) => a[k] < b[k]);
  if (ahead && behind) return "incomparable";
  if (ahead) return "newer";
  if (behind) return "older";
  return "equal";
}

/** Equal V with a different bundle hash is incomparable: some write did not advance V. */
function compare(
  delivery: SessionDelivery,
  high: OutputRecord,
): "newer" | "equal" | "older" | "incomparable" {
  const order = vectorOrder(delivery.vector, high.vector);
  if (order === "equal" && delivery.bundleHash !== high.bundleHash) return "incomparable";
  return order;
}

/**
 * Every output advances ONLY to its page's nextCursor: never past an event it did not render or
 * that its stable state does not subsume. A full-state page (and a resync, which the server answers
 * with one from the retained floor) holds only unsubsumed events, so its nextCursor is the head
 * when there are none. `headSequence` is display only, never a cursor.
 */
function cursorOf(delivery: SessionDelivery): number {
  return delivery.page.nextCursor;
}

/** Where a session's next read starts: a full-state read when nothing is confirmed (or SessionStart). */
function startsFull(record: OutputRecord | null, fullState: boolean | undefined): boolean {
  return record === null || record.confirmedCursor === null || fullState === true;
}

/** The binding identity a session's state belongs to (a genuine change discards that state). */
export function identityOf(origin: string, delivery: SessionDelivery): string {
  return JSON.stringify({ origin, ...delivery.binding });
}

/** `<pilot home>/state/<binding digest>/sessions/<session key digest>/`. */
const digest = (parts: string[]): string =>
  createHash("sha256").update(parts.join("\0"), "utf8").digest("hex").slice(0, 32);

export function sessionStateDir(
  home: string,
  binding: { origin: string; projectId: string; deviceId: string; workspaceRoot: string },
  sessionKey: string,
): string {
  return path.join(
    home,
    "state",
    digest([binding.origin, binding.projectId, binding.deviceId, binding.workspaceRoot]),
    "sessions",
    digest([sessionKey]),
  );
}

const STATE_SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS output (
    slot TEXT PRIMARY KEY CHECK (slot IN ('committed', 'pending')),
    record TEXT NOT NULL
  );
`;

function openState(dir: string): DatabaseSync {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "state.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(STATE_SCHEMA);
  fs.chmodSync(file, 0o600);
  return db;
}

function readSlot(db: DatabaseSync, slot: "committed" | "pending"): OutputRecord | null {
  const row = db.prepare("SELECT record FROM output WHERE slot = ?").get(slot) as
    { record: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.record) as OutputRecord);
}

function readIdentity(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'identity'").get() as
    { value: string } | undefined;
  return row?.value ?? null;
}

/** State read WITHOUT the lease, for the prefetch cursor and for tests. May be stale by design. */
export function readSessionOutput(dir: string): {
  identity: string | null;
  committed: OutputRecord | null;
  pending: OutputRecord | null;
} {
  if (!fs.existsSync(path.join(dir, "state.sqlite"))) {
    return { identity: null, committed: null, pending: null };
  }
  const db = openState(dir);
  try {
    return {
      identity: readIdentity(db),
      committed: readSlot(db, "committed"),
      pending: readSlot(db, "pending"),
    };
  } finally {
    db.close();
  }
}

/** Write every byte to a file descriptor, blocking until done (a pipe may accept partial writes). */
export function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    } catch (cause) {
      if ((cause as { code?: string }).code !== "EAGAIN") throw cause;
    }
  }
}

export interface RenderInput {
  readonly delivery: SessionDelivery;
  readonly record: OutputRecord;
  /** Render the stable context in full (full, reset, repeat) or only the receipt header. */
  readonly full: boolean;
  /** The previous output's fate is unknown: this is a labelled repeat. */
  readonly repeat: boolean;
}

export interface DeliverOptions {
  readonly stateDir: string;
  readonly origin: string;
  readonly waitMs: number;
  /**
   * Server delivery read (§7.4 step 1), bounded by its own timeout. A `fullState` read pages only
   * the events the stable state does not subsume, so its cursor may reach the head.
   */
  readonly fetch: (
    afterSeq: number,
    page?: { readonly limit?: number; readonly fullState?: boolean },
  ) => Promise<SessionDelivery>;
  /** Render one output; must throw rather than truncate mandatory context. */
  readonly render: (input: RenderInput) => string;
  /** Characters the rendered output may use. */
  readonly budget: number;
  /** Write ALL bytes (blocking). */
  readonly write: (text: string) => void;
  /** Best-effort fenced report after the lease. */
  readonly report?: (report: SessionOutputReport) => Promise<void>;
  readonly sessionKey: string;
  /**
   * The hooks: nothing is written when nothing is new (no changed context, no pending event).
   * Nothing written is nothing delivered: no intent, fence, vector or report moves, and the last
   * written output stays what the session holds. Only the read position moves: a page with no
   * notice reaches the head, so every notice up to it has still been written.
   */
  readonly onlyWhenNew?: boolean;
  /** PreToolUse: never the first delivery of a session. */
  readonly neverFirst?: boolean;
  /**
   * SessionStart: the conversation cannot be assumed to hold earlier outputs (new, resumed,
   * cleared or compacted), so the output is full state even at an unchanged vector.
   */
  readonly fullState?: boolean;
  /**
   * Runs after completion, still inside the lease, so local bookkeeping is serialized too. Also
   * runs when nothing was new, with the output the session already holds.
   */
  readonly onCompleted?: (record: OutputRecord, delivery: SessionDelivery) => Promise<void>;
  readonly checkpoint?: Checkpoint;
  /**
   * TESTS ONLY: record what this actor's own first lock attempt found (see `LeaseObservation`).
   * Production never sets it and keeps a single BEGIN IMMEDIATE under the full busy timeout.
   */
  readonly observeLease?: boolean;
}

/**
 * What this call's lease acquisition took, and — only when a test asks — what the lock answered.
 *
 * `acquireElapsedMs` is the whole `acquireLease` call on a monotonic clock: creating the state
 * directory, opening the database, setting its mode and pragmas, AND waiting for the lock. It is
 * latency, not proof of contention: review 25 delayed the setup alone, resumed after the lease was
 * released, and still saw a large number.
 *
 * `observation` exists only when the caller passed `observeLease`. It is what the FIRST real
 * `BEGIN IMMEDIATE` of this actor found (`firstAttemptBusy`), and, when that was busy, how long this
 * actor then waited for the same lock (`lockWaitMs`). That is resource-level evidence belonging to
 * this actor, which no elapsed time and no other process's outcome can supply.
 */
export interface LeaseWait {
  readonly acquireElapsedMs: number;
  readonly observation?: LeaseObservation;
}

export interface LeaseObservation {
  readonly firstAttemptBusy: boolean;
  readonly lockWaitMs: number;
}

export type DeliverOutcome = LeaseWait &
  (
    | { readonly status: "written"; readonly record: OutputRecord; readonly refetched: number }
    | { readonly status: "busy" }
    /** `held`: this session already has a written output, so nothing new means up to date. */
    | { readonly status: "nothing-new"; readonly held: boolean; readonly refetched: number }
  );

/** Lease acquisition: false when the lock was not obtained within the wait bound. */
/** Whether a SQLite error is the lock being held elsewhere, as opposed to a real failure. */
const isBusy = (cause: unknown) => /locked|busy/i.test((cause as Error).message);

function acquireLease(
  dir: string,
  waitMs: number,
  observed?: { firstAttemptBusy: boolean; lockWaitMs: number },
): DatabaseSync | null {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "lease.sqlite");
  const lease = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  const bound = Math.max(0, Math.floor(waitMs));
  if (observed === undefined) {
    // Every production caller: one BEGIN IMMEDIATE under the full busy timeout, as always.
    lease.exec(`PRAGMA busy_timeout = ${String(bound)}`);
    try {
      lease.exec("BEGIN IMMEDIATE");
      return lease;
    } catch (cause) {
      lease.close();
      if (isBusy(cause)) return null;
      throw cause;
    }
  }
  // OBSERVED (tests only). The SAME lock, asked first without waiting, so this actor's own attempt
  // records whether it met a held lease. Then the same BEGIN IMMEDIATE under what is left of the
  // bound, so the total wait, the busy fallback and everything after acquisition are unchanged.
  const askedAt = performance.now();
  lease.exec("PRAGMA busy_timeout = 0");
  try {
    lease.exec("BEGIN IMMEDIATE");
    observed.firstAttemptBusy = false;
    observed.lockWaitMs = 0;
    return lease;
  } catch (cause) {
    if (!isBusy(cause)) {
      lease.close();
      throw cause;
    }
  }
  observed.firstAttemptBusy = true;
  const remaining = Math.max(0, Math.floor(bound - (performance.now() - askedAt)));
  lease.exec(`PRAGMA busy_timeout = ${String(remaining)}`);
  try {
    lease.exec("BEGIN IMMEDIATE");
    observed.lockWaitMs = performance.now() - askedAt;
    return lease;
  } catch (cause) {
    lease.close();
    observed.lockWaitMs = performance.now() - askedAt;
    if (isBusy(cause)) return null;
    throw cause;
  }
}

function releaseLease(lease: DatabaseSync): void {
  try {
    lease.exec("ROLLBACK");
  } finally {
    lease.close();
  }
}

/**
 * Deliver one output to one native session (PLAN §7.4 steps 1-11). Returns `busy` when the lease
 * was not obtained within `waitMs`; the caller applies the event's fallback (step 12).
 */
export async function deliverToSession(options: DeliverOptions): Promise<DeliverOutcome> {
  const { stateDir, origin, checkpoint } = options;
  const at = async (name: CheckpointName) => {
    if (checkpoint !== undefined) await checkpoint(name);
  };

  // 1. Prefetch at the confirmed progress read without the lease. It may be stale; step 5
  //    corrects it. With nothing confirmed, or for SessionStart, it is a full-state read.
  const unlocked = readSessionOutput(stateDir);
  let fullRead = startsFull(unlocked.committed, options.fullState);
  let delivery = await options.fetch(unlocked.committed?.confirmedCursor ?? 0, {
    fullState: fullRead,
  });
  await at("prefetched");

  // 2. The lease. Busy past the bound is a fallback, never a takeover. The time this call spends
  //    inside the acquisition is measured and reported: it is the only evidence of contention that
  //    belongs to THIS actor (review 24).
  const observed =
    options.observeLease === true ? { firstAttemptBusy: false, lockWaitMs: 0 } : undefined;
  const askedAt = performance.now();
  const lease = acquireLease(stateDir, options.waitMs, observed);
  const leaseWait: LeaseWait = {
    acquireElapsedMs: performance.now() - askedAt,
    ...(observed === undefined ? {} : { observation: { ...observed } }),
  };
  if (lease === null) return { status: "busy", ...leaseWait };
  let refetched = 0;
  let written: OutputRecord | null = null;
  const state = openState(stateDir);
  try {
    await at("lease-acquired");

    // 3. State of another binding is not this session's history, but only an AUTHORITATIVE read
    //    decides that (G7): the prefetched reply may predate another holder's newer binding.
    const storedIdentity = readIdentity(state);
    let identity = identityOf(origin, delivery);
    if (storedIdentity !== null && storedIdentity !== identity) {
      const prefetchedIdentity = identity;
      const stored = readSlot(state, "committed") ?? readSlot(state, "pending");
      fullRead = startsFull(stored, options.fullState);
      delivery = await options.fetch(stored?.confirmedCursor ?? 0, { fullState: fullRead });
      refetched += 1;
      identity = identityOf(origin, delivery);
      if (identity !== storedIdentity && identity !== prefetchedIdentity) {
        throw new Error("the binding changed again during delivery; nothing was discarded; retry");
      }
    }
    // A confirmed change (or a first output): the old rows are ignored now and deleted only in the
    // same transaction as the next intent, so any failure before it leaves them intact.
    const discard = storedIdentity !== identity;

    // 4. A pending intent is an output that may already have happened: promote it, durably. It
    //    carries the last confirmed progress, so promotion never advances progress (G6).
    if (!discard) {
      const pending = readSlot(state, "pending");
      if (pending !== null) {
        state.exec("BEGIN IMMEDIATE");
        state
          .prepare(
            "INSERT INTO output (slot, record) VALUES ('committed', ?) ON CONFLICT (slot) DO UPDATE SET record = excluded.record",
          )
          .run(JSON.stringify({ ...pending, uncertain: true }));
        state.prepare("DELETE FROM output WHERE slot = 'pending'").run();
        state.exec("COMMIT");
      }
    }
    const high = discard ? null : readSlot(state, "committed");

    // 5. Compare; refetch under the lease when the prefetch is older, incomparable, at a stale
    //    cursor or of the wrong page kind (a full-state page skips subsumed notices). Only a
    //    genuine regression after the refetch is a reset.
    let order = high === null ? "newer" : compare(delivery, high);
    let reset: string | null = null;
    if (
      high !== null &&
      (order === "older" ||
        order === "incomparable" ||
        delivery.page.afterSeq !== (high.confirmedCursor ?? 0) ||
        fullRead !== startsFull(high, options.fullState))
    ) {
      fullRead = startsFull(high, options.fullState);
      delivery = await options.fetch(high.confirmedCursor ?? 0, { fullState: fullRead });
      refetched += 1;
      if (identityOf(origin, delivery) !== identity) {
        throw new Error("the binding changed while the output lease was held; retry");
      }
      order = compare(delivery, high);
      if (order === "older" || order === "incomparable") {
        reset = `the server's context regressed (${order}) against this session's recorded output`;
      }
    }

    // 6. Choose the output. A session whose recorded state was discarded under the lease (another
    //    binding) needs a full-state read from the start, not the page the prefetch took.
    if (high === null && (!fullRead || delivery.page.afterSeq !== 0)) {
      fullRead = true;
      delivery = await options.fetch(0, { fullState: true });
      refetched += 1;
      if (identityOf(origin, delivery) !== identity) {
        throw new Error("the binding changed while the output lease was held; retry");
      }
    }
    const fullState =
      reset !== null ||
      high === null ||
      high.confirmedCursor === null ||
      delivery.page.resync ||
      options.fullState === true;
    // A vector that moved over the SAME stable context changes nothing this session was shown.
    const changedContext = order === "newer" && delivery.bundleHash !== high?.bundleHash;
    let kind: OutputKind;
    if (reset !== null) kind = "reset";
    else if (fullState || changedContext) kind = "full";
    else kind = high.uncertain ? "full" : "receipt";
    if (options.neverFirst === true && high === null)
      return { status: "nothing-new", held: false, refetched, ...leaseWait };
    if (
      options.onlyWhenNew === true &&
      high !== null &&
      kind === "receipt" &&
      delivery.page.items.length === 0
    ) {
      if (delivery.page.nextCursor > (high.confirmedCursor ?? 0)) {
        state
          .prepare("UPDATE output SET record = ? WHERE slot = 'committed'")
          .run(JSON.stringify({ ...high, confirmedCursor: delivery.page.nextCursor }));
      }
      await options.onCompleted?.(high, delivery).catch(() => undefined);
      return { status: "nothing-new", held: true, refetched, ...leaseWait };
    }
    let repeat =
      kind === "full" && high?.uncertain === true && high.bundleHash === delivery.bundleHash;
    let cursor = cursorOf(delivery);

    // Output bounds: mandatory context is never cut; an event page that does not fit is re-read
    // with a smaller limit, which only ever moves the cursor less far.
    const record = (): OutputRecord => ({
      gen: reset !== null ? (high?.gen ?? 0) + 1 : (high?.gen ?? 1),
      vector: delivery.vector,
      bundleHash: delivery.bundleHash,
      fence: (high?.fence ?? 0) + 1,
      cursor,
      kind,
      uncertain: false,
      reason: reset,
      confirmedCursor: high?.confirmedCursor ?? null,
    });
    const renderNow = () =>
      options.render({
        delivery,
        record: record(),
        full: kind !== "receipt",
        repeat,
      });
    let text = renderNow();
    while (text.length > options.budget && delivery.page.items.length > 1) {
      const before = delivery.bundleHash;
      const wasResync = delivery.page.resync;
      delivery = await options.fetch(delivery.page.afterSeq, {
        limit: Math.floor(delivery.page.items.length / 2),
        fullState: fullRead,
      });
      refetched += 1;
      if (identityOf(origin, delivery) !== identity || delivery.page.resync !== wasResync) {
        throw new Error("the binding or event log changed while the output was bounded; retry");
      }
      if (delivery.bundleHash !== before && high !== null) {
        // The stable context moved between the two reads: decide again against the high-water
        // mark. Nothing has been written yet, so anything but a plain advance is retried.
        const moved = compare(delivery, high);
        if (reset !== null || moved === "older" || moved === "incomparable") {
          throw new Error("the context changed while the output was being bounded; retry");
        }
        if (moved === "newer") {
          kind = "full";
          repeat = false;
        }
      }
      cursor = cursorOf(delivery);
      text = renderNow();
    }
    if (text.length > options.budget) {
      throw Object.assign(new Error("the rendered context exceeds the client budget"), {
        code: "CONTEXT_TOO_LARGE",
      });
    }
    const intent = record();

    const commitIntent = () => {
      state.exec("BEGIN IMMEDIATE");
      if (discard) {
        state.prepare("DELETE FROM output").run();
        state
          .prepare(
            "INSERT INTO meta (key, value) VALUES ('identity', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          )
          .run(identity);
      }
      state
        .prepare(
          "INSERT INTO output (slot, record) VALUES ('pending', ?) ON CONFLICT (slot) DO UPDATE SET record = excluded.record",
        )
        .run(JSON.stringify(intent));
      state.exec("COMMIT");
    };
    const complete = () => {
      state.exec("BEGIN IMMEDIATE");
      const done: OutputRecord = {
        ...intent,
        uncertain: intent.kind === "receipt" ? (high?.uncertain ?? false) : false,
        confirmedCursor: intent.cursor,
      };
      state
        .prepare(
          "INSERT INTO output (slot, record) VALUES ('committed', ?) ON CONFLICT (slot) DO UPDATE SET record = excluded.record",
        )
        .run(JSON.stringify(done));
      state.prepare("DELETE FROM output WHERE slot = 'pending'").run();
      state.exec("COMMIT");
      written = done;
    };

    // 7. INTENT, durable before any byte reaches stdout.
    commitIntent();
    await at("intent-committed");
    // 8. Every byte.
    options.write(text);
    await at("stdout-written");
    // 9. COMPLETION.
    complete();
    await at("completion-committed");
    if (options.onCompleted !== undefined && written !== null) {
      await options.onCompleted(written, delivery).catch(() => undefined);
    }
  } finally {
    // 10. The lease ends here (an abandoned holder's lock is released by the operating system).
    state.close();
    releaseLease(lease);
  }

  // 11. Best effort, after the lease, fenced by (gen, V, fence) on the server.
  const done = written as OutputRecord | null;
  if (done === null) return { status: "nothing-new", held: false, refetched, ...leaseWait };
  await at("lease-released");
  if (options.report !== undefined) {
    await options
      .report({
        sessionKey: options.sessionKey,
        gen: done.gen,
        vector: done.vector,
        bundleHash: done.bundleHash,
        fence: done.fence,
        cursor: done.cursor,
        kind: done.kind,
        reason: done.reason,
      })
      .catch(() => undefined);
  }
  await at("after-report");
  return { status: "written", record: done, refetched, ...leaseWait };
}

const noticeFile = (home: string, sessionKey: string): string =>
  path.join(home, "notices", `${digest([sessionKey])}.sqlite`);

/** How long an ended or forgotten session's notice record is kept. */
const NOTICE_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** Drop an ended session's notice record, and any not touched for 30 days. Never throws. */
export function sweepNotices(home: string, endedSessionKey?: string): void {
  try {
    if (endedSessionKey !== undefined)
      fs.rmSync(noticeFile(home, endedSessionKey), { force: true });
    const dir = path.join(home, "notices");
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const file = path.join(dir, name);
      if (Date.now() - fs.statSync(file).mtimeMs > NOTICE_KEPT_MS) fs.rmSync(file, { force: true });
    }
  } catch {
    /* housekeeping: the next session tries again */
  }
}

/**
 * Silence must never look like safety: whether this session is protected, remembered across the
 * separate processes its hooks run in, so that a change is said once. `off` is why it is not ("" when
 * it is). `write` is called exactly once, with whether this differs from what the session was last
 * told; the record moves only after it returns, under one write lock.
 */
export function sayProtection(
  home: string,
  sessionKey: string,
  off: string,
  write: (changed: boolean) => void,
): void {
  const file = noticeFile(home, sessionKey);
  // A session that was never cut off has no record, and needs none.
  if (off === "" && !fs.existsSync(file)) return write(false);
  let db: DatabaseSync;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("CREATE TABLE IF NOT EXISTS notice (id INTEGER PRIMARY KEY, off TEXT NOT NULL)");
    db.exec("BEGIN IMMEDIATE");
  } catch {
    // Nothing can be remembered: saying it again is better than not saying it.
    return write(off !== "");
  }
  try {
    const row = db.prepare("SELECT off FROM notice WHERE id = 1").get() as
      { off: string } | undefined;
    write((row?.off ?? "") !== off);
    db.prepare(
      "INSERT INTO notice (id, off) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET off = excluded.off",
    ).run(off);
    db.exec("COMMIT");
  } finally {
    db.close(); // rolls back an uncommitted record
  }
}
