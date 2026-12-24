import type { EventEmitter } from "node:events";
import { connect, createServer } from "node:net";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  OWNERSHIP_LOCK_NAMESPACE,
  acquireProjectOwnership,
  projectLockKey,
} from "../src/ownership.js";
import {
  CONNECTION_LOST,
  STATEMENT_NAMES_FULL,
  STATEMENT_NAME_CAP,
  createPool,
  rollback,
} from "../src/pool.js";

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

/** One distinct parameterised text per number. */
const numbered = (i: number) => `SELECT $1::int + ${String(i)} AS n`;

/** This session's protocol-level prepared statements (parameterless, so never named itself). */
const prepared = async (q: { query: Pool["query"] }) =>
  (
    await q.query<{ name: string; statement: string }>(
      "SELECT name, statement FROM pg_prepared_statements WHERE NOT from_sql ORDER BY prepare_time",
    )
  ).rows;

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
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE 'cocurrent-owner-%'",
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

describe.skipIf(DATABASE_URL === "")("createPool names parameterised statements (CC-035)", () => {
  test("the same text is prepared once per connection, through pool.query and a checked-out client", async () => {
    const pool = createPool(DATABASE_URL) as Pool;
    try {
      const client = await pool.connect();
      const pid = await pidOf(client);
      const text = "SELECT $1::int + 1 AS n";
      for (const v of [1, 2, 3]) expect((await client.query(text, [v])).rows[0]?.n).toBe(v + 1);
      client.release();
      // The pool has made only this one connection, so pool.query borrows it again.
      expect(pool.totalCount).toBe(1);
      expect((await pool.query(text, [9])).rows[0]?.n).toBe(10);
      const again = await pool.connect();
      expect(await pidOf(again)).toBe(pid);
      const mine = (await prepared(again)).filter((r) => r.statement === text);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.name).toMatch(/^cc_[0-9a-f]{24}$/);
      again.release();
    } finally {
      await pool.end();
    }
  });

  test("parameterless and multi-statement strings stay unnamed and keep working", async () => {
    const pool = createPool(DATABASE_URL) as Pool;
    try {
      const client = await pool.connect();
      try {
        // Several statements in one string: only the simple protocol accepts it.
        const results = (await client.query("SELECT 1 AS a; SELECT 2 AS b")) as unknown as {
          rows: unknown[];
        }[];
        expect(results.map((r) => r.rows)).toEqual([[{ a: 1 }], [{ b: 2 }]]);
        await client.query("BEGIN");
        await client.query("SET LOCAL statement_timeout = 0");
        await client.query("SELECT 1");
        await client.query("COMMIT");
        // An empty values array is parameterless too.
        await client.query("SELECT 3", []);
        expect(await prepared(client)).toEqual([]);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  test("a failed statement neither poisons its name nor the connection", async () => {
    const pool = createPool(DATABASE_URL) as Pool;
    try {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        // Parse fails: the relation does not exist. pg must parse it again next time.
        const missing = "SELECT n FROM cc035_no_such_table WHERE n = $1";
        await expect(client.query(missing, [1])).rejects.toThrow(/does not exist/);
        await expect(client.query(missing, [1])).rejects.toThrow(/does not exist/);
        expect(await prepared(client)).toEqual([]);
        // Parse succeeds, execution fails: the name stays usable with another value.
        const divide = "SELECT 10 / $1::int AS q";
        await expect(client.query(divide, [0])).rejects.toThrow(/division by zero/);
        expect((await client.query(divide, [5])).rows[0]?.q).toBe(2);
        // Inside a transaction: the failure aborts it, ROLLBACK ends it, the text runs again.
        await client.query("BEGIN");
        await expect(client.query(divide, [0])).rejects.toThrow(/division by zero/);
        await expect(client.query(divide, [2])).rejects.toThrow(/current transaction is aborted/);
        await client.query("ROLLBACK");
        expect((await client.query(divide, [2])).rows[0]?.q).toBe(5);
        expect((await prepared(client)).map((r) => r.statement)).toEqual([divide]);
        // A statement the server cancels (statement_timeout) leaves the same, usable name.
        const sleepy = "SELECT pg_sleep($1::float8) AS slept";
        await client.query("BEGIN");
        await client.query("SET LOCAL statement_timeout = 50");
        await expect(client.query(sleepy, [1])).rejects.toThrow(/statement timeout/);
        await client.query("ROLLBACK");
        await client.query(sleepy, [0]);
      } catch (err) {
        broken = err instanceof Error ? err : new Error(String(err));
        throw err;
      } finally {
        client.release(broken);
      }
    } finally {
      await pool.end();
    }
  });

  test("a value pg cannot serialize poisons neither the name nor the next borrower", async () => {
    // pg throws while binding (a BigInt or a cycle in a JSON value), after it sent Parse, then
    // closes the statement on the server but keeps it recorded as parsed. Before the fix every
    // later call of the text on that connection failed: prepared statement "cc_..." does not exist.
    const pool = createPool(DATABASE_URL) as Pool;
    try {
      const client = await pool.connect();
      const pid = await pidOf(client);
      const used = "SELECT $1::jsonb AS j";
      const fresh = "SELECT $1::jsonb -> 'n' AS n";
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      let broken: Error | undefined;
      try {
        expect((await client.query(used, [{ n: 0 }])).rows).toEqual([{ j: { n: 0 } }]);
        // A transaction helper: a prepared text and a first use both throw before Bind.
        await client.query("BEGIN");
        await expect(client.query(used, [{ n: 1n }])).rejects.toThrow(/BigInt/);
        await expect(client.query(fresh, [cycle])).rejects.toThrow(/circular/);
        broken = await rollback(client);
        expect(broken).toBeUndefined();
      } finally {
        client.release(broken);
      }
      // The pool has only that connection: the next borrower gets it and both texts answer.
      const again = await pool.connect();
      try {
        expect(await pidOf(again)).toBe(pid);
        expect((await again.query(used, [{ n: 1 }])).rows).toEqual([{ j: { n: 1 } }]);
        expect((await again.query(fresh, [{ n: 2 }])).rows).toEqual([{ n: 2 }]);
      } finally {
        again.release();
      }
    } finally {
      await pool.end();
    }
  });

  test("COCURRENT_DB_STATEMENT_NAMES=off runs every statement unnamed, and they still answer", async () => {
    const { config } = loadConfig({ COCURRENT_DB_STATEMENT_NAMES: "off" });
    const pool = createPool(DATABASE_URL, config.statementNames) as Pool;
    try {
      const text = "SELECT $1::int + 1 AS n";
      expect((await pool.query(text, [1])).rows).toEqual([{ n: 2 }]);
      const client = await pool.connect();
      try {
        for (const v of [2, 3])
          expect((await client.query(text, [v])).rows).toEqual([{ n: v + 1 }]);
        expect(await prepared(client)).toEqual([]);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  test("past the cap a connection runs new texts unnamed and reports it once", async () => {
    const pool = createPool(DATABASE_URL) as Pool;
    let full = 0;
    (pool as unknown as EventEmitter).on(STATEMENT_NAMES_FULL, () => (full += 1));
    try {
      const client = await pool.connect();
      const fresh = await pool.connect();
      try {
        for (let i = 0; i < STATEMENT_NAME_CAP; i += 1) await client.query(numbered(i), [0]);
        expect(full).toBe(0);
        expect(await prepared(client)).toHaveLength(STATEMENT_NAME_CAP);
        // Two new texts past the cap, and a known one: all answer, only the known one is named.
        expect((await client.query(numbered(-1), [1])).rows[0]?.n).toBe(0);
        expect((await client.query(numbered(-2), [1])).rows[0]?.n).toBe(-1);
        expect((await client.query(numbered(7), [1])).rows[0]?.n).toBe(8);
        expect(full).toBe(1);
        const statements = (await prepared(client)).map((r) => r.statement);
        expect(statements).toHaveLength(STATEMENT_NAME_CAP);
        expect(statements).not.toContain(numbered(-1));
        // Another connection has its own names and its own cap.
        await fresh.query(numbered(-1), [1]);
        expect((await prepared(fresh)).map((r) => r.statement)).toEqual([numbered(-1)]);
        expect(full).toBe(1);
      } finally {
        client.release();
        fresh.release();
      }
    } finally {
      await pool.end();
    }
  });
});
