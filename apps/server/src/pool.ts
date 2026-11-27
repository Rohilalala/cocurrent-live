import pg from "pg";
import type { Pool, PoolClient } from "pg";

/**
 * Emitted on the pool once per lost connection, idle or checked out, with the error
 * (operability.ts counts and logs it).
 */
export const CONNECTION_LOST = "cocurrent:connection-lost";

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

/** Null when no database URL is configured, so readiness can say why. */
export function createPool(databaseUrl: string | null): Pool | null {
  if (databaseUrl === null) return null;
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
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
    // A dead connection can raise more than one 'error'; report it once.
    let reported = false;
    client.on("error", (err) => {
      if (!reported) pool.emit(CONNECTION_LOST, err);
      reported = true;
    });
  });
  return pool;
}
