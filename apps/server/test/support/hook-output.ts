import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

/**
 * One hook-shaped stdout document, read the way a client reads it.
 *
 * Moved here in M8 (review 22) from collab-delivery.integration.ts so the capacity harness reads a
 * delivery the SAME way this suite does. The capacity harness used to run a multiline regex over
 * the serialized JSON instead of decoding `hookSpecificOutput.additionalContext`, which finds
 * nothing and therefore never contradicts a "nothing was lost" claim.
 */

/** One rendered update notice: `- #<seq> <type>[ (addressed to you)]: <summary> [<subjectId>]`. */
export interface RenderedItem {
  readonly seq: number;
  readonly type: string;
  readonly addressed: boolean;
  readonly subjectId: string;
}

export interface Output {
  readonly kind: "full" | "receipt" | "reset";
  readonly repeat: boolean;
  readonly gen: number;
  readonly fence: number;
  readonly vector: readonly [number, number, number, number];
  readonly bundleHash: string;
  readonly events: readonly number[];
  readonly items: readonly RenderedItem[];
  readonly hasMore: boolean;
  readonly text: string;
}

const ITEM = /^- #(\d+) ([a-z][a-z_.]*)( \(addressed to you\))?: (.*) \[([^\]]+)\]$/gm;

/** The line a hook prints when it stops protecting a session, for `code`; fails on anything else. */
export function offLine(stdout: string, code: string): string {
  const { systemMessage } = JSON.parse(stdout === "" ? "{}" : stdout) as { systemMessage?: string };
  if (systemMessage?.startsWith(`Cocurrent is NOT protecting this session (${code})`) !== true) {
    throw new Error(`expected the ${code} line, got ${stdout.slice(0, 300)}`);
  }
  return systemMessage;
}

/**
 * One hook-shaped stdout document, parsed from the header every delivery carries. Null for a hook
 * that delivered nothing: no output at all, or only the protection line.
 */
export function parse(stdout: string): Output | null {
  if (stdout === "") return null;
  const text = (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } })
    .hookSpecificOutput.additionalContext;
  if (text.startsWith("Cocurrent is ")) return null;
  const events = {
    events: [...text.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1])),
    items: [...text.matchAll(ITEM)].map((m) => ({
      seq: Number(m[1]),
      type: m[2] as string,
      addressed: m[3] !== undefined,
      subjectId: m[5] as string,
    })),
    hasMore: text.includes("more pending: next checkpoint or status"),
    text,
  };
  // Notices alone carry no ordering key or hash: read those from the session's ledger.
  if (text.startsWith("## Cocurrent updates ")) {
    return {
      kind: "receipt",
      repeat: false,
      gen: 0,
      fence: 0,
      vector: [0, 0, 0, 0],
      bundleHash: "",
      ...events,
    };
  }
  const order =
    /order: generation (\d+), fence (\d+), vector \(memberGeneration (\d+), contextRevision (\d+), specRevision (\d+), roomRevision (\d+)\)/.exec(
      text,
    );
  if (order === null) throw new Error(`no order header in ${text.slice(0, 300)}`);
  const n = (i: number) => Number(order[i]);
  return {
    kind: text.startsWith("# Cocurrent context (RESET)")
      ? "reset"
      : text.startsWith("# Cocurrent context receipt")
        ? "receipt"
        : "full",
    repeat: text.startsWith("# Cocurrent approved project context (REPEAT)"),
    gen: n(1),
    fence: n(2),
    vector: [n(3), n(4), n(5), n(6)],
    bundleHash: /bundleHash: ([a-f0-9]{64})/.exec(text)?.[1] ?? "",
    ...events,
  };
}

export const must = (output: Output | null): Output => {
  if (output === null) throw new Error("expected an output, got an empty stdout");
  return output;
};

/** Whether another process holds a session's output lease, probed without waiting. */
export function leaseHeld(dir: string): boolean {
  const db = new DatabaseSync(join(dir, "lease.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return false;
  } catch (cause) {
    if (/locked|busy/i.test(String(cause))) return true;
    throw cause;
  } finally {
    db.close();
  }
}

/**
 * Hold a session's output lease from this process until the returned function is called, so a test
 * can measure how long another process waits for it. The same lock the connector takes.
 */
export function holdLease(dir: string): () => void {
  const db = new DatabaseSync(join(dir, "lease.sqlite"));
  db.exec("PRAGMA busy_timeout = 0");
  db.exec("BEGIN IMMEDIATE");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  };
}

/**
 * One measurement of a REAL contended output lease (A46, reviews 23, 24 and 25).
 *
 * Review 23 replaced "400 ms passed" with gate markers; review 24 showed a separate child's `busy`
 * proves nothing about the child being measured, and moved the timer into the measured actor;
 * review 25 showed that timer spans lease SETUP as well as waiting, so a child delayed inside setup
 * and resumed after the release still produced a large number.
 *
 * The evidence is now the lock itself, observed by the measured actor: with `observeLease`, its
 * first real `BEGIN IMMEDIATE` is asked without waiting, and `firstAttemptBusy` records whether the
 * lock refused THAT actor. No elapsed time, gate name or other process's outcome decides.
 *
 * Boundaries, all on the child's monotonic clock unless stated:
 *   `lockWaitMs`        from this actor's busy first attempt to its acquisition. THE WAIT.
 *   `acquireElapsedMs`  the whole acquisition call, setup included. Latency, never proof.
 *   `releaseMs`         this process's release → the child's `lease-acquired` marker (wall clock).
 */
export interface ContentionFacts {
  /** What the measured actor's own first lock attempt found. */
  readonly firstAttemptBusy: boolean;
  readonly lockWaitMs: number;
  readonly acquireElapsedMs: number;
  /** When this process released, and when the child recorded `lease-acquired` (wall clock). */
  readonly releasedAt: number;
  readonly acquiredAt: number;
  /** Recorded context, never the proof: what a separate short-bound delivery reported. */
  readonly busyOutcome: string;
}

/** Whether a window may be counted as contention for the child whose wait is reported. */
export const isProvenContention = (facts: ContentionFacts): boolean =>
  facts.firstAttemptBusy && facts.acquiredAt >= facts.releasedAt;

/** The lease fields a delivery child printed in its own outcome line. */
export function leaseObservationOf(stderr: string): {
  acquireElapsedMs: number;
  firstAttemptBusy: boolean | null;
  lockWaitMs: number;
  status: string;
} {
  for (const line of stderr.split("\n").toReversed()) {
    try {
      const parsed = JSON.parse(line) as {
        outcome?: {
          status?: string;
          acquireElapsedMs?: number;
          observation?: { firstAttemptBusy?: boolean; lockWaitMs?: number };
        };
      };
      if (parsed.outcome === undefined) continue;
      return {
        acquireElapsedMs: parsed.outcome.acquireElapsedMs ?? -1,
        firstAttemptBusy: parsed.outcome.observation?.firstAttemptBusy ?? null,
        lockWaitMs: parsed.outcome.observation?.lockWaitMs ?? -1,
        status: parsed.outcome.status ?? "none",
      };
    } catch {
      /* not the outcome line */
    }
  }
  return { acquireElapsedMs: -1, firstAttemptBusy: null, lockWaitMs: -1, status: "none" };
}
