import type { Pool, PoolClient } from "pg";
import { Busy, rollback } from "../pool.js";

/** Admissions waiting in memory for one room's turn, and how long one waits. */
export const TURN_WAITING = 128;
export const TURN_DEADLINE_MS = 10_000;
// A key is held while a room's turn is taken; its array is who waits for it.
const lines = new Map<string, (() => void)[]>();

/**
 * One admission per room at a time holds a pool connection; the others wait here, without one.
 * Behind the room lock they would each keep a connection while doing nothing, and two members of
 * a room took all ten (CC-024). A snapshot admission is the slow holder of that lock.
 *
 * ponytail: held in this process's memory, like the lock order it mirrors; a second process is
 * still correct (the row lock), it only bounds its own connections.
 */
export async function inTurn<T>(roomId: string, work: () => Promise<T>): Promise<T> {
  let line = lines.get(roomId);
  if (line === undefined) lines.set(roomId, (line = []));
  else {
    const waiting = line;
    if (waiting.length >= TURN_WAITING) throw new Busy("too many admissions wait for this room");
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(new Busy("no turn for this room in time"));
      }, TURN_DEADLINE_MS);
      waiting.push(start);
    });
  }
  try {
    return await work();
  } finally {
    const next = line.shift();
    if (next === undefined) lines.delete(roomId);
    else next();
  }
}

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
