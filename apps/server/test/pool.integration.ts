import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";

/**
 * A lost database connection is an 'error' EVENT: on the pool for an idle client, on the client
 * for one checked out mid-transaction. Before createPool absorbed both, each raised an unhandled
 * 'error' event and exited the process, so a database outage crashed the server instead of making
 * it not ready (CC-016). The backends are terminated with pg_terminate_backend, as a restart or
 * failover would; vitest fails the run on the unhandled event if the guard regresses.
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

  test("a connection the database drops, idle or mid-transaction, never exits the process", async () => {
    const victim = createPool(DATABASE_URL) as Pool;
    try {
      const idle = await victim.connect();
      const idlePid = await pidOf(idle);
      idle.release();
      const busy = await victim.connect();
      await busy.query("BEGIN");
      const busyPid = await pidOf(busy);
      await admin.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [
        [idlePid, busyPid],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The transaction's next statement fails for its caller; the broken client is discarded.
      await expect(busy.query("SELECT 1")).rejects.toThrow();
      busy.release(true);
      expect((await victim.query<{ one: number }>("SELECT 1 AS one")).rows[0]?.one).toBe(1);
    } finally {
      await victim.end();
    }
  });
});
