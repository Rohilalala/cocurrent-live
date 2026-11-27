import type { EventEmitter } from "node:events";
import { connect, createServer } from "node:net";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  OWNERSHIP_LOCK_NAMESPACE,
  acquireProjectOwnership,
  projectLockKey,
} from "../src/ownership.js";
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

/** The refusal codes of one acquisition attempt, or the acquisition itself. */
const codes = async (url: string, project: string) => {
  const result = await acquireProjectOwnership(url, project);
  return result.ok ? result : result.problems.map((p) => p.code);
};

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

  test("a connection reset at any step of acquiring or releasing ownership is a refusal, not an exit", async () => {
    // A TCP proxy that resets both sides the moment a client chunk contains `needle` (any chunk
    // when null).
    const target = new URL(DATABASE_URL);
    const resetOn = async (needle: string | null, attempt: (url: string) => Promise<void>) => {
      const proxy = createServer((client) => {
        const upstream = connect(Number(target.port || "5432"), target.hostname);
        for (const s of [client, upstream]) s.on("error", () => s.destroy());
        client.on("data", (chunk: Buffer) => {
          if (needle !== null && !chunk.includes(needle)) return void upstream.write(chunk);
          client.resetAndDestroy();
          upstream.destroy();
        });
        upstream.pipe(client);
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const via = new URL(DATABASE_URL);
      via.hostname = "127.0.0.1";
      via.port = String((proxy.address() as { port: number }).port);
      try {
        await attempt(via.href);
        // Any late 'error' event on an abandoned client would fail the run as unhandled.
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        await new Promise((resolve) => proxy.close(resolve));
      }
    };
    const owners = async () =>
      (
        await admin.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'cocurrent-owner-%'",
        )
      ).rows[0]?.n as number;
    const before = await owners();

    await resetOn(null, async (url) => {
      expect(await codes(url, "cc016-reset-connect")).toEqual(["OWNERSHIP_DATABASE_UNAVAILABLE"]);
    });
    await resetOn("pg_try_advisory_lock", async (url) => {
      expect(await codes(url, "cc016-reset-lock")).toEqual(["OWNERSHIP_QUERY_FAILED"]);
    });
    // Someone holds the lock, so the refusal looks up the holder, and that lookup is reset.
    const other = new pg.Client({ connectionString: DATABASE_URL });
    await other.connect();
    await other.query("SELECT pg_advisory_lock($1, $2)", [
      OWNERSHIP_LOCK_NAMESPACE,
      projectLockKey("cc016-reset-lookup"),
    ]);
    try {
      await resetOn("pg_locks l JOIN", async (url) => {
        expect(await codes(url, "cc016-reset-lookup")).toEqual(["PROJECT_ALREADY_OWNED"]);
      });
    } finally {
      await other.end();
    }
    // A reset while releasing is not reported as a loss.
    await resetOn("pg_advisory_unlock", async (url) => {
      const result = await acquireProjectOwnership(url, "cc016-reset-release");
      if (!result.ok) throw new Error("not acquired");
      let lost = 0;
      result.ownership.events.on("lost", () => (lost += 1));
      await result.ownership.release();
      expect(lost).toBe(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await owners()).toBe(before);
  });
});
