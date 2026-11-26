import pg from "pg";
import type { Pool } from "pg";

/**
 * Emitted on the pool once per lost connection, idle or checked out, with the error
 * (operability.ts counts and logs it).
 */
export const CONNECTION_LOST = "cocurrent:connection-lost";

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
    // No statement outlives the 15 s request timeout (CC-016): the server cancels one that runs
    // too long, and the client gives up a second later on a database that stopped answering, so a
    // stall cannot hold every connection. Readiness and the metrics query set 2 s of their own.
    // ponytail: migrations share the bound; exempt migrate() when one needs longer.
    statement_timeout: 15_000,
    query_timeout: 16_000,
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
