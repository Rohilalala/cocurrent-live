import type { Pool } from "pg";
import { canonicalHash } from "@cocurrent/contracts";

type Queryable = { query: Pool["query"] };

/** Retention of replay identity (docs/mcp-collaboration/PLAN.md §7.2). */
const LEDGER_TTL = "7 days";

export class RequestIdReused extends Error {
  readonly code = "REQUEST_ID_REUSED";
  constructor() {
    super("this request id was already used with different content");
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
 * Must run inside `withRoomLock`, which is what serializes concurrent duplicates: the second one
 * finds the first's committed entry and replays it. An exact retry returns the stored response,
 * however many other updates happened in between; the same id with different content is refused
 * and writes nothing. Callers attach a freshly read "current" view to a replay; a stored response
 * is history, never current authorization.
 */
export async function runLedgered<T>(
  db: Queryable,
  key: LedgerKey,
  body: unknown,
  perform: () => Promise<T>,
): Promise<{ replayed: boolean; response: T }> {
  const bodyHash = canonicalHash(body as never);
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
  return { replayed: false, response };
}
