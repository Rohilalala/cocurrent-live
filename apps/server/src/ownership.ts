import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import pg from "pg";
import type { BoundaryProblem } from "@cocurrent/contracts";

/**
 * Single-owner enforcement for the local pilot service.
 *
 * There may be only ONE active service/worker per project. The existing
 * in-process chain in the demo runtime serializes work inside one process and
 * says nothing about a second process, so ownership is held in PostgreSQL: a
 * DEDICATED session takes a project-scoped `pg_advisory_lock`, which the
 * database releases automatically when that session ends, however it ends.
 *
 * Deliberately NOT a general distributed lease: no renewal timer, no fencing
 * tokens, no lock table to garbage-collect. A session-scoped advisory lock is
 * the smallest mechanism that is correct across processes, and the pilot is one
 * operator on one machine.
 *
 * FAIL CLOSED. If the owning connection drops, ownership is gone the instant
 * PostgreSQL notices, and this emits `lost`. The supervisor must then stop
 * accepting and scheduling work and abort bounded execution rather than
 * continuing as a zombie that still believes it owns the project.
 */

/** Application-defined namespace so this cannot collide with another advisory user. */
const LOCK_NAMESPACE = 0x0c0c;

/** Exported so a caller can find or terminate the owning backend by LOCK. */
export const OWNERSHIP_LOCK_NAMESPACE = LOCK_NAMESPACE;

/** Stable per-project 32-bit key. */
export function projectLockKey(projectId: string): number {
  const digest = createHash("sha256").update(projectId, "utf8").digest();
  // Signed 32-bit: pg_advisory_lock(int, int) takes two int4s.
  return digest.readInt32BE(0);
}

/**
 * Short, stable owning-session name derived from the lock key.
 *
 * Bounded well under the 63-byte application_name limit for ANY project id.
 */
export function ownerApplicationName(key: number): string {
  return `cocurrent-owner-${(key >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * SQL selecting the backend pids that hold this project's ownership lock.
 *
 * Matching on the lock rather than on application_name is what makes owner
 * identification correct regardless of project-id length.
 */
export function ownerBackendQuery(): string {
  return `SELECT a.pid, a.application_name AS app
            FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE l.locktype = 'advisory' AND l.classid = $1 AND l.objid = $2 AND l.granted`;
}

export interface ProjectOwnership {
  readonly projectId: string;
  /** Fires once when ownership is lost for any reason other than release(). */
  readonly events: EventEmitter;
  /** True until released or lost. */
  held(): boolean;
  /** Confirms the owning session is still alive AND still holds the lock. */
  verify(): Promise<boolean>;
  release(): Promise<void>;
}

export type AcquireResult =
  | { readonly ok: true; readonly ownership: ProjectOwnership }
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] };

/**
 * Try to become the single owner of `projectId`.
 *
 * Uses `pg_try_advisory_lock`, so a second process gets an immediate, clear
 * refusal rather than blocking forever behind the first.
 */
export async function acquireProjectOwnership(
  databaseUrl: string,
  projectId: string,
): Promise<AcquireResult> {
  const key = projectLockKey(projectId);
  // PostgreSQL truncates application_name at 63 bytes (NAMEDATALEN-1), so a long
  // project id silently produces a truncated name and any exact-match lookup by
  // name fails. The name carries the LOCK KEY, which is short and stable, and
  // every lookup below matches on pg_locks rather than on this string.
  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: ownerApplicationName(key),
  });
  // Before connect: a connection lost while connecting or during the lock query is an 'error'
  // EVENT, and unhandled it exits the process (CC-016). The pending query rejects anyway, so the
  // attempt ends below as could-not-acquire and the client is ended.
  client.on("error", () => undefined);

  try {
    await client.connect();
  } catch (err) {
    return {
      ok: false,
      problems: [
        {
          code: "OWNERSHIP_DATABASE_UNAVAILABLE",
          // Never echo the URL: it carries credentials.
          detail: `could not open the ownership session: ${errCode(err)}`,
        },
      ],
    };
  }

  let taken = false;
  try {
    const res = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [LOCK_NAMESPACE, key],
    );
    taken = res.rows[0]?.locked === true;
  } catch (err) {
    await client.end().catch(() => undefined);
    return {
      ok: false,
      problems: [
        { code: "OWNERSHIP_QUERY_FAILED", detail: `advisory lock failed: ${errCode(err)}` },
      ],
    };
  }

  if (!taken) {
    // Report who holds it, to make the refusal actionable without guessing.
    let holder = "another process";
    try {
      const who = await client.query<{ pid: number; app: string | null }>(ownerBackendQuery(), [
        LOCK_NAMESPACE,
        key >>> 0,
      ]);
      const row = who.rows[0];
      if (row !== undefined) holder = `pid ${String(row.pid)} (${row.app ?? "unknown"})`;
    } catch {
      /* the refusal stands even if we cannot name the holder */
    }
    await client.end().catch(() => undefined);
    return {
      ok: false,
      problems: [
        {
          code: "PROJECT_ALREADY_OWNED",
          detail: `project ${projectId} is already served by ${holder}; only one service may run per project`,
        },
      ],
    };
  }

  const events = new EventEmitter();
  let live = true;
  let releasing = false;

  const lose = (reason: string): void => {
    if (!live) return;
    live = false;
    if (!releasing) events.emit("lost", { reason });
  };

  // Any transport failure means the lock is gone as far as PostgreSQL is
  // concerned. Treat it as loss immediately rather than discovering it later.
  client.on("error", (err: unknown) => lose(`ownership connection error: ${errCode(err)}`));
  client.on("end", () => lose("ownership connection closed"));

  const ownership: ProjectOwnership = {
    projectId,
    events,
    held: () => live,
    async verify(): Promise<boolean> {
      if (!live) return false;
      try {
        const res = await client.query<{ held: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND classid = $1 AND objid = $2
                AND granted AND pid = pg_backend_pid()
           ) AS held`,
          [LOCK_NAMESPACE, key >>> 0],
        );
        const ok = res.rows[0]?.held === true;
        if (!ok) lose("advisory lock is no longer held by this session");
        return ok;
      } catch (err) {
        lose(`ownership verification failed: ${errCode(err)}`);
        return false;
      }
    },
    async release(): Promise<void> {
      releasing = true;
      live = false;
      try {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_NAMESPACE, key]);
      } catch {
        /* ending the session releases it regardless */
      }
      await client.end().catch(() => undefined);
    },
  };

  return { ok: true, ownership };
}

/** Error identity without leaking a connection string or credentials. */
function errCode(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const e = err as { code?: unknown; name?: unknown };
    if (typeof e.code === "string") return e.code;
    if (typeof e.name === "string") return e.name;
  }
  return "unknown";
}
