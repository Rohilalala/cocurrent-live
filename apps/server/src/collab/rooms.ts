import type { Pool, PoolClient } from "pg";
import { rollback } from "../pool.js";

/**
 * Run `mutate` in one transaction that holds the room row FOR UPDATE until commit.
 *
 * The room row is the single lock for every room mutation (docs/mcp-collaboration/PLAN.md §7.1),
 * so admission, ledger lookups and event numbering in one room are totally ordered.
 * ponytail: one lock per room; per-claim advisory ranges only if a room outgrows 5-8 participants.
 */
export async function withRoomLock<T>(
  pool: Pool,
  roomId: string,
  mutate: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const room = await client.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [
      roomId,
    ]);
    if (room.rowCount === 0) throw new Error("no such room");
    const result = await mutate(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/** node-postgres returns BIGINT as a string; refuse anything that is not a safe integer. */
export function toSeq(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a safe sequence: ${String(value)}`);
  return n;
}
