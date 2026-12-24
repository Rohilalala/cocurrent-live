import type { Pool, PoolClient } from "pg";
import { Busy, rollback } from "../pool.js";

/** How many requests may wait in memory for one room's turn, of them one member's, how long. */
export const TURN_WAITING = 128;
export const TURN_PER_MEMBER = 32;
export const TURN_DEADLINE_MS = 10_000;

interface Waiter {
  readonly by: string | null;
  readonly start: () => void;
}
// A key is held while a room's turn is taken; its array is who waits for it, first come first.
const lines = new Map<string, Waiter[]>();

/** Take the room's turn, waiting in line without a connection; answers with what gives it back. */
async function turn(roomId: string, by: string | null): Promise<() => void> {
  let line = lines.get(roomId);
  if (line === undefined) lines.set(roomId, (line = []));
  else {
    const waiting = line;
    if (
      by !== null &&
      (waiting.length >= TURN_WAITING ||
        waiting.filter((w) => w.by === by).length >= TURN_PER_MEMBER)
    ) {
      throw new Busy("too much is already waiting for this room");
    }
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const me: Waiter = {
        by,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      if (by !== null) {
        timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(me), 1);
          reject(new Busy("no turn for this room in time"));
        }, TURN_DEADLINE_MS);
      }
      waiting.push(me);
    });
  }
  return () => {
    const next = line.shift();
    if (next === undefined) lines.delete(roomId);
    else next.start();
  };
}

/**
 * Run `mutate` in one transaction that holds the room row FOR UPDATE until commit.
 *
 * The room row is the single lock for every room mutation (docs/mcp-collaboration/PLAN.md §7.1),
 * so admission, ledger lookups and event numbering in one room are totally ordered.
 *
 * Who waits for it waits in this process's memory, not on a database connection (CC-024): behind
 * the row lock each waiter held one of the ten while doing nothing, so one slow admission and a
 * few small requests left none for anyone, in this room or elsewhere. `by` is the member asking,
 * who may be told to come back (Busy, a 503); null is work that must not be refused and waits.
 * Never call it for a room from inside that room's own turn.
 *
 * ponytail: one lock per room; per-claim advisory ranges only if a room outgrows 5-8 participants.
 * The line is per process: a second server process would still be correct (the row lock), and
 * would only hold one connection each while waiting for the other's.
 */
export async function withRoomLock<T>(
  pool: Pool,
  roomId: string,
  by: string | null,
  mutate: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const done = await turn(roomId, by);
  try {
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
  } finally {
    done();
  }
}

/** node-postgres returns BIGINT as a string; refuse anything that is not a safe integer. */
export function toSeq(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a safe sequence: ${String(value)}`);
  return n;
}
