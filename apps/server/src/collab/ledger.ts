import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { canonicalHash } from "@cocurrent/contracts";

type Queryable = { query: Pool["query"] };

/** Retention of replay identity (docs/mcp-collaboration/PLAN.md §7.2). */
const LEDGER_TTL = "7 days";

/**
 * Advisory-lock namespace for ledger keys, beside ownership's 0x0c0c. The two-int form keeps it
 * apart from the migration lock's single-bigint form as well.
 */
export const LEDGER_LOCK_NAMESPACE = 0x0c0d;

/** Stable signed 32-bit lock key for one ledger key. */
export function ledgerLockKey(key: LedgerKey): number {
  return createHash("sha256")
    .update(JSON.stringify([key.actorDeviceId, key.operation, key.requestId]), "utf8")
    .digest()
    .readInt32BE(0);
}

export class RequestIdReused extends Error {
  readonly code = "REQUEST_ID_REUSED";
  constructor() {
    super("this request id is already in use with different content or in another room");
    this.name = "RequestIdReused";
  }
}

export interface LedgerKey {
  readonly actorDeviceId: string;
  readonly operation: string;
  readonly requestId: string;
  readonly roomId: string;
}

/**
 * Perform `perform` at most once per (actor device, operation, request id) while the entry lives.
 *
 * Must run inside `withRoomLock`. The room lock does NOT cover the ledger key, whose scope is the
 * device, not the room: the same key can arrive in two rooms, each under its own room lock. So the
 * key itself is locked first, with a transaction-scoped advisory lock taken right after the room
 * lock (lock order: room row, ledger key, then any other row). A concurrent holder of the same key
 * makes this transaction wait in the database until it commits or rolls back; the lookup then sees
 * its entry. An exact retry in the same room returns the stored response, however many other
 * updates happened in between; any other reuse of a live key (different body or different room)
 * is refused with REQUEST_ID_REUSED before `perform` runs, and writes nothing. The primary key stays
 * the backstop: if a writer that bypasses this function commits the key first, the insert's unique
 * violation is reported as REQUEST_ID_REUSED and the caller's transaction rolls back.
 *
 * Callers attach a freshly read "current" view to a replay; a stored response is history, never
 * current authorization.
 * ponytail: 32-bit key hash; a collision only makes two unrelated keys wait for each other.
 */
export async function runLedgered<T>(
  db: Queryable,
  key: LedgerKey,
  body: unknown,
  perform: () => Promise<T>,
): Promise<{ replayed: boolean; response: T }> {
  const bodyHash = canonicalHash(body as never);
  await db.query("SELECT pg_advisory_xact_lock($1, $2)", [
    LEDGER_LOCK_NAMESPACE,
    ledgerLockKey(key),
  ]);
  const found = await db.query<{ body_hash: string; room_id: string; response: T; live: boolean }>(
    `SELECT body_hash, room_id, response, expires_at > now() AS live
       FROM collab_request_ledger
      WHERE actor_device_id = $1 AND operation = $2 AND request_id = $3
      FOR UPDATE`,
    [key.actorDeviceId, key.operation, key.requestId],
  );
  const entry = found.rows[0];
  if (entry !== undefined && entry.live) {
    if (entry.body_hash !== bodyHash || entry.room_id !== key.roomId) throw new RequestIdReused();
    return { replayed: true, response: entry.response };
  }
  if (entry !== undefined) {
    await db.query(
      "DELETE FROM collab_request_ledger WHERE actor_device_id = $1 AND operation = $2 AND request_id = $3",
      [key.actorDeviceId, key.operation, key.requestId],
    );
  }
  const response = await perform();
  try {
    await db.query(
      `INSERT INTO collab_request_ledger
         (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, now() + $7::interval)`,
      [
        key.actorDeviceId,
        key.operation,
        key.requestId,
        key.roomId,
        bodyHash,
        JSON.stringify(response),
        LEDGER_TTL,
      ],
    );
  } catch (cause) {
    // Backstop only: reachable when a writer bypassed the key lock. The transaction is already
    // aborted, so the caller's rollback discards everything `perform` did.
    if ((cause as { code?: unknown }).code === "23505") throw new RequestIdReused();
    throw cause;
  }
  return { replayed: false, response };
}
