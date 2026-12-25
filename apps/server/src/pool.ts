import { createHash } from "node:crypto";
import pg from "pg";
import type { Pool, PoolClient } from "pg";

/**
 * Emitted on the pool once per lost connection, idle or checked out, with the error
 * (operability.ts counts and logs it).
 */
export const CONNECTION_LOST = "cocurrent:connection-lost";

/**
 * Emitted on the pool once per connection that holds STATEMENT_NAME_CAP named statements and
 * meets one more new text, which then runs unnamed (operability.ts counts and logs it).
 */
export const STATEMENT_NAMES_FULL = "cocurrent:statement-names-full";

/**
 * Most distinct named statements one connection keeps. The server's own SQL is about 430
 * parameterised texts; a prepared statement holds about 26 KB of backend memory (measured,
 * docs/OPERATIONS.md), so this bounds a connection's share at about 13 MB if a text is ever built
 * without a bound.
 */
export const STATEMENT_NAME_CAP = 500;

/**
 * Every parameterised statement on this client runs as a NAMED prepared statement, so PostgreSQL
 * parses and plans it once per connection instead of on every call (CC-035: planning cost about
 * three times execution, docs/CAPACITY.md). Only a string with values is named: pg already sends
 * those through the extended protocol, which takes one statement per string, so naming changes
 * nothing but plan reuse. Parameterless strings (BEGIN, SET LOCAL, migrations, several statements
 * in one string) keep the simple protocol. The name is a hash of the text. pg forgets a name whose
 * Parse failed, so an erroring statement is parsed again next time, not poisoned.
 *
 * One failure is not a server error: a value pg cannot serialize (a BigInt or a cycle in a JSON
 * value, a throwing toPostgres) throws in pg after Parse was sent, and pg then closes the
 * statement on the server while keeping it recorded as parsed, so every later call of the name
 * would fail with "prepared statement ... does not exist". After any failure that is not a
 * server error, this connection runs that text unnamed (null). pool.query discards a connection
 * on any error, so only a checked-out client needs it.
 */
function nameStatements(pool: Pool, client: PoolClient): void {
  const names = new Map<string, string | null>();
  let full = false;
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  (client as { query: unknown }).query = (...args: unknown[]) => {
    const [text, values] = args;
    if (typeof text !== "string" || !Array.isArray(values) || values.length === 0) {
      return query(...args);
    }
    let name = names.get(text);
    if (name === undefined && names.size < STATEMENT_NAME_CAP) {
      name = `cc_${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
      names.set(text, name);
    }
    if (name === undefined) {
      if (!full) pool.emit(STATEMENT_NAMES_FULL);
      full = true;
      return query(...args);
    }
    if (name === null) return query(...args);
    const result = query({ name, text }, ...args.slice(1));
    // The callback form returns nothing; only pool.query uses it, and it discards the connection.
    if (!(result instanceof Promise)) return result;
    // Chained, not observed on the side: a rejection the caller never handles stays unhandled.
    return result.catch((err: unknown) => {
      if (!(err instanceof pg.DatabaseError)) names.set(text, null);
      throw err;
    });
  };
}

/**
 * ROLLBACK, answering its error when it failed. Pass that to `release()`: a session whose
 * transaction did not end cleanly is then discarded rather than handed to the next borrower
 * still inside it.
 */
export async function rollback(client: PoolClient): Promise<Error | undefined> {
  try {
    await client.query("ROLLBACK");
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error("ROLLBACK failed");
  }
}

/**
 * Null when no database URL is configured, so readiness can say why. `statementNames` false
 * (COCURRENT_DB_STATEMENT_NAMES=off, config.ts) runs every statement unnamed, as before CC-035.
 */
export function createPool(databaseUrl: string | null, statementNames = true): Pool | null {
  if (databaseUrl === null) return null;
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: POOL_MAX,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // TCP keepalive on idle connections, so a peer that vanished is noticed.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // The server cancels a statement that outlives the 15 s request timeout and ends a session
    // left idle inside a transaction (CC-016); the session stays consistent either way. No
    // client-side query timeout: pg keeps a timed-out session open, mid-transaction, and the
    // pool would hand it to the next borrower. migrate() lifts the statement bound for itself.
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 60_000,
    application_name: "cocurrent-server",
  });
  // A lost connection (database restart, network cut, terminated backend) is an 'error' EVENT:
  // on the pool for an idle client, on the client itself for one checked out between statements
  // (mid-transaction). Unhandled, either exits the process, so a database outage crashed the
  // server instead of making it not ready (CC-016). The pending or next query on that client
  // still rejects, the pool discards it on release, and readiness reports the outage.
  pool.on("error", () => undefined);
  pool.on("connect", (client) => {
    if (statementNames) nameStatements(pool, client);
    // A dead connection can raise more than one 'error'; report it once.
    let reported = false;
    client.on("error", (err) => {
      if (!reported) pool.emit(CONNECTION_LOST, err);
      reported = true;
    });
  });
  return pool;
}

/** Connections one server process holds at most. */
export const POOL_MAX = 10;

/** Too much is already waiting for the same thing; the caller may retry (503). */
export class Busy extends Error {}

/**
 * No connection in time: the pool is full, or the database did not answer. pg-pool gives these no
 * code, so its two messages are matched; the caller may retry (503, never 500).
 */
export function databaseBusy(err: unknown): boolean {
  return (
    err instanceof Busy ||
    (err instanceof Error &&
      (err.message === "timeout exceeded when trying to connect" ||
        err.message === "Connection terminated due to connection timeout"))
  );
}

export const PURGE_PENDING =
  "purged data is back from a restored backup: run delete-cli.js replay --apply first";

/**
 * A restored backup can hold what was purged since it was taken: nothing is served until the
 * purge has run again (delete-cli.ts replay, docs/BACKUP.md). Every server start asks.
 */
export async function purgePending(pool: pg.Pool): Promise<boolean> {
  const res = await pool.query("SELECT 1 FROM cocurrent_deletions WHERE replay LIMIT 1");
  return (res.rowCount ?? 0) > 0;
}
