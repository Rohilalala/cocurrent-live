import type { Pool, PoolClient } from "pg";
import { Busy, POOL_MAX, rollback } from "../pool.js";

/** How many requests may wait in memory for one room's turn, of them one member's, how long. */
export const TURN_WAITING = 128;
export const TURN_PER_MEMBER = 32;
export const TURN_DEADLINE_MS = 10_000;
/**
 * How many of one room hold a connection at once: the one holding the row lock, and one behind it
 * in PostgreSQL, so that the order two requests take is still the row lock's and can be watched
 * there. A room never takes more of the pool than this.
 */
export const ROOM_CONNECTIONS = 2;
/**
 * How many rooms' turns one member's requests hold at once, over all rooms: a room's limit alone
 * let a member at work in five slow rooms hold all ten connections.
 */
export const MEMBER_CONNECTIONS = 4;
/**
 * How many connections all room work holds at once, so that two of the pool's are never held by
 * work that waits for a room's lock: without it three members in slow rooms held all ten, and
 * sign-ins, heartbeats and reads failed for every company.
 */
export const ALL_ROOMS_CONNECTIONS = POOL_MAX - 2;
const everyRoom = (by: string | null, refusable: boolean) =>
  turn("every room", ALL_ROOMS_CONNECTIONS, by, refusable);

interface Waiter {
  readonly by: string | null;
  readonly start: () => void;
}
interface Line {
  taken: number;
  /** Who waits, first come first. */
  readonly waiting: Waiter[];
}
const lines = new Map<string, Line>();

/** Take one of `places` under `key`, waiting in line; answers with what gives it back. */
async function turn(
  key: string,
  places: number,
  by: string | null,
  refusable: boolean,
): Promise<() => void> {
  let line = lines.get(key);
  if (line === undefined) lines.set(key, (line = { taken: 0, waiting: [] }));
  const { waiting } = line;
  if (line.taken < places) line.taken += 1;
  else {
    if (
      refusable &&
      (waiting.length >= TURN_WAITING ||
        waiting.filter((w) => w.by === by).length >= TURN_PER_MEMBER)
    ) {
      throw new Busy("too much is already waiting");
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
      if (refusable) {
        timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(me), 1);
          reject(new Busy("no turn in time"));
        }, TURN_DEADLINE_MS);
      }
      waiting.push(me);
    });
  }
  const held = line;
  return () => {
    // A turn passes straight to the next in line; only an empty line gives it up.
    const next = held.waiting.shift();
    if (next !== undefined) return next.start();
    held.taken -= 1;
    if (held.taken === 0) lines.delete(key);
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
 * few small requests left none for anyone, in this room or elsewhere. `by` is the member the work
 * is charged to, and null only for work that is nobody's (the operator's expiry). A member may be
 * told to come back (Busy, a 503), except with `keep`: a record that nothing would make again, of
 * which the caller bounds how many wait (a refused manifest, a participant's stated capture block).
 * Never call it for a room from inside that room's own turn.
 *
 * ponytail: one lock per room; per-claim advisory ranges only if a room outgrows 5-8 participants.
 * The line is per process: a second server process would still be correct (the row lock), and
 * would only hold its own two while waiting for the other's.
 */
export async function withRoomLock<T>(
  pool: Pool,
  roomId: string,
  by: string | null,
  mutate: (db: PoolClient) => Promise<T>,
  keep = false,
): Promise<T> {
  const refusable = by !== null && !keep;
  // The member's place, then the room's, then one of all rooms'. Whoever holds the last waits for
  // no further turn, so each holder of an earlier one gets on and the order cannot deadlock.
  const mine =
    by === null ? undefined : await turn(`member ${by}`, MEMBER_CONNECTIONS, by, refusable);
  let done: (() => void) | undefined;
  let last: (() => void) | undefined;
  try {
    done = await turn(`room ${roomId}`, ROOM_CONNECTIONS, by, refusable);
    last = await everyRoom(by, refusable);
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
    last?.();
    done?.();
    mine?.();
  }
}

/**
 * Run `work`, which locks these rooms' rows in its own transaction, once no request of this
 * process is behind them: it waits here, holding nothing, not in PostgreSQL holding a connection
 * and whatever it locked first (an approval holds its project's lead row, which every later
 * approval, room creation and approver change waits for). It takes all of each room's places;
 * one such caller at a time takes a room's, or two would each hold one and wait for the other.
 */
export async function whenRoomsFree<T>(
  roomIds: readonly string[],
  by: string | null,
  work: () => Promise<T>,
): Promise<T> {
  const held: (() => void)[] = [];
  try {
    for (const id of roomIds.toSorted()) {
      held.push(await turn(`all ${id}`, 1, by, by !== null));
      for (let i = 0; i < ROOM_CONNECTIONS; i += 1) {
        held.push(await turn(`room ${id}`, ROOM_CONNECTIONS, by, by !== null));
      }
    }
    held.push(await everyRoom(by, by !== null));
    return await work();
  } finally {
    for (const giveBack of held.toReversed()) giveBack();
  }
}

/** node-postgres returns BIGINT as a string; refuse anything that is not a safe integer. */
export function toSeq(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a safe sequence: ${String(value)}`);
  return n;
}
