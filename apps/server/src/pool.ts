import pg from "pg";
import type { Pool } from "pg";

/** Null when no database URL is configured, so readiness can say why. */
export function createPool(databaseUrl: string | null): Pool | null {
  if (databaseUrl === null) return null;
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: "cocurrent-server",
  });
}
