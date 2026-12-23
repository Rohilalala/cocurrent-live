import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import type { Pool } from "pg";

/**
 * Every row of every table and every file name under `dataDir`: equal means nothing was stored.
 * `last_seen_at` is left out: resolving the caller, which the credential check does first, records
 * that the session or device was seen.
 */
export async function fingerprint(pool: Pool, dataDir?: string): Promise<string> {
  const tables = await pool.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const hash = createHash("sha256");
  for (const { name } of tables.rows) {
    const rows = await pool.query<{ row: string }>(
      `SELECT (to_jsonb(t) - 'last_seen_at')::text AS row FROM "${name}" t ORDER BY 1`,
    );
    hash.update(JSON.stringify([name, rows.rows]));
  }
  if (dataDir !== undefined && existsSync(dataDir)) {
    hash.update(JSON.stringify(readdirSync(dataDir, { recursive: true }).toSorted()));
  }
  return hash.digest("hex");
}
