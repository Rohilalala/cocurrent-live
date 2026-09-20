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

/** One hook-shaped stdout document, parsed from the header every output carries. */
export function parse(stdout: string): Output | null {
  if (stdout === "") return null;
  const text = (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } })
    .hookSpecificOutput.additionalContext;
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
