import type { Pool } from "pg";

/**
 * Delete or change audit rows to tidy a test up, through migration 0021's one named way: the
 * permission and the statement share one transaction.
 */
export async function purgeAudit(pool: Pool, sql: string, values: unknown[] = []): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT cocurrent_allow_audit_purge()");
    await client.query(sql, values);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
