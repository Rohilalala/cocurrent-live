import type { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CONNECTION_LOST, createPool } from "../src/pool.js";

/**
 * A lost database connection is an 'error' EVENT: on the pool for an idle client (pg-pool
 * re-emits it), on the client for one checked out mid-transaction. Before createPool absorbed
 * both, each raised an unhandled 'error' event and exited the process, so a database outage
 * crashed the server instead of making it not ready (CC-016). The backends are terminated with
 * pg_terminate_backend, as a restart or failover would; vitest fails the run on an unhandled
 * event if either guard regresses. Every entry point (index, migrate-cli, demo-cli,
 * pilot-bootstrap-cli, pilot-serve-cli) builds its pool here; ownership.ts's own pg.Client has
 * its own listener.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const pidOf = async (q: { query: Pool["query"] }) =>
  Number((await q.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);

describe.skipIf(DATABASE_URL === "")("createPool and lost connections", () => {
  let admin: Pool;

  beforeAll(() => {
    admin = createPool(DATABASE_URL) as Pool;
  });

  afterAll(async () => {
    await admin?.end();
  });

  test("an idle and a mid-transaction connection the database drops never exit the process", async () => {
    const victim = createPool(DATABASE_URL) as Pool;
    const lost: unknown[] = [];
    (victim as unknown as EventEmitter).on(CONNECTION_LOST, (err) => void lost.push(err));
    try {
      // Two distinct connections: one goes back to the pool idle, one stays in a transaction.
      const idle = await victim.connect();
      const busy = await victim.connect();
      const idlePid = await pidOf(idle);
      const busyPid = await pidOf(busy);
      expect(idlePid).not.toBe(busyPid);
      idle.release();
      await busy.query("BEGIN");
      expect(victim.idleCount).toBe(1);
      await admin.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [
        [idlePid, busyPid],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Idle path: the pool dropped the dead client. Busy path: its caller's next statement fails.
      expect(victim.idleCount).toBe(0);
      await expect(busy.query("SELECT 1")).rejects.toThrow();
      busy.release(true);
      // One report per lost connection, whichever state it was in.
      expect(lost).toHaveLength(2);
      expect((await victim.query<{ one: number }>("SELECT 1 AS one")).rows[0]?.one).toBe(1);
    } finally {
      await victim.end();
    }
  });
});
