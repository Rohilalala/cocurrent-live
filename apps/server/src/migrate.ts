import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { rollback } from "./pool.js";

/**
 * Minimal forward-only migration harness: ordered .sql files, one row per
 * applied file, checksum recorded so an already-applied file cannot be edited.
 *
 * ponytail: plain SQL files plus a version table; introduce a migration library
 * only if reversible migrations or branching histories are actually needed.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

/** Advisory lock key so two API instances cannot migrate concurrently. */
const LOCK_KEY = 8_142_305_517_216_244n % 9_223_372_036_854_775_807n;

const FILENAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

export interface MigrationFile {
  readonly version: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .toSorted();
  return files.map((filename) => {
    const match = FILENAME.exec(filename);
    if (match === null || match[1] === undefined) {
      throw new Error(`migration filename must look like 0001_name.sql, found ${filename}`);
    }
    const sql = readFileSync(join(dir, filename), "utf8");
    return {
      version: match[1],
      filename,
      sql,
      checksum: createHash("sha256").update(sql, "utf8").digest("hex"),
    };
  });
}

/** Highest version present on disk, or null when there are no migrations. */
export function latestAvailableVersion(dir: string = MIGRATIONS_DIR): string | null {
  const all = readMigrations(dir);
  return all.length === 0 ? null : (all[all.length - 1]?.version ?? null);
}

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS cocurrent_migrations (
  version    TEXT        PRIMARY KEY,
  filename   TEXT        NOT NULL,
  checksum   TEXT        NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

const SELECT_APPLIED =
  "SELECT version, filename, checksum FROM cocurrent_migrations ORDER BY version";

export interface AppliedMigration {
  readonly version: string;
  readonly filename: string;
  readonly checksum: string;
}

/** Create the ledger if absent. Only the migration path may perform this DDL. */
export async function ensureMigrationLedger(client: PoolClient): Promise<void> {
  await client.query(CREATE_TABLE);
}

/**
 * True when the ledger table exists. Uses to_regclass so a probe never has to
 * provoke (and swallow) an undefined-table error, and never creates anything.
 */
export async function migrationLedgerExists(client: PoolClient): Promise<boolean> {
  const res = await client.query<{ present: string | null }>(
    "SELECT to_regclass('cocurrent_migrations')::text AS present",
  );
  return (res.rows[0]?.present ?? null) !== null;
}

/**
 * Read the applied ledger. This is READ-ONLY on purpose: readiness calls it as a
 * probe, and a probe that quietly ran CREATE TABLE would mutate the database it
 * is meant to be inspecting. Call ensureMigrationLedger first when migrating.
 */
export async function readAppliedMigrations(client: PoolClient): Promise<AppliedMigration[]> {
  const res = await client.query<AppliedMigration>(SELECT_APPLIED);
  return res.rows;
}

export interface HistoryProblem {
  readonly code:
    | "DUPLICATE_SOURCE_VERSION"
    | "APPLIED_MISSING_FROM_SOURCE"
    | "VERSION_MISMATCH"
    | "FILENAME_MISMATCH"
    | "CHECKSUM_MISMATCH";
  readonly detail: string;
}

/**
 * The applied ledger must be an exact prefix of the ordered source migrations:
 * same versions, same filenames, same checksums, same order.
 *
 * Comparing a version map instead of a prefix is what let three separate
 * corruptions through: an emptied migrations directory looked like "nothing
 * pending", a renamed file looked like a new migration, and a 0000_ file added
 * after 0001 was applied retroactively. Position-wise comparison rejects all of
 * them, while still permitting appends after the applied head and unchanged
 * reruns.
 */
export function validateHistory(
  available: readonly MigrationFile[],
  applied: readonly AppliedMigration[],
): HistoryProblem[] {
  const problems: HistoryProblem[] = [];

  const seen = new Set<string>();
  for (const m of available) {
    if (seen.has(m.version)) {
      problems.push({
        code: "DUPLICATE_SOURCE_VERSION",
        detail: `version ${m.version} is claimed by more than one file, including ${m.filename}`,
      });
    }
    seen.add(m.version);
  }

  for (const [i, row] of applied.entries()) {
    const source = available[i];
    if (source === undefined) {
      problems.push({
        code: "APPLIED_MISSING_FROM_SOURCE",
        detail: `${row.filename} (version ${row.version}) is applied but absent from the source migrations`,
      });
      continue;
    }
    if (source.version !== row.version) {
      problems.push({
        code: "VERSION_MISMATCH",
        detail: `position ${i} is version ${source.version} on disk but ${row.version} in the ledger; history may not be reordered or back-filled`,
      });
      continue;
    }
    if (source.filename !== row.filename) {
      problems.push({
        code: "FILENAME_MISMATCH",
        detail: `version ${row.version} was applied as ${row.filename} but is now ${source.filename}; applied migrations may not be renamed`,
      });
    }
    if (source.checksum !== row.checksum) {
      problems.push({
        code: "CHECKSUM_MISMATCH",
        detail: `${row.filename} changed after it was applied (recorded ${row.checksum.slice(0, 12)}, on disk ${source.checksum.slice(0, 12)}); migrations are append-only`,
      });
    }
  }

  return problems;
}

export interface MigrateResult {
  readonly applied: string[];
  readonly alreadyApplied: string[];
  readonly latestVersion: string | null;
}

/**
 * Applies every pending migration inside one transaction. History is validated
 * before any DDL runs, so a corrupted history aborts without partial effect.
 */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  const available = readMigrations(dir);
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    // A migration may run longer than the pool's 15 s statement bound (pool.ts).
    await client.query("SET LOCAL statement_timeout = 0");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
    await ensureMigrationLedger(client);
    const applied = await readAppliedMigrations(client);

    const problems = validateHistory(available, applied);
    if (problems.length > 0) {
      throw new Error(
        `migration history is not append-only: ${problems.map((p) => p.detail).join("; ")}`,
      );
    }

    // Everything before applied.length is verified identical, so the remainder
    // is exactly the pending appends, in order.
    const pending = available.slice(applied.length);
    for (const m of pending) {
      await client.query(m.sql);
      await client.query(
        "INSERT INTO cocurrent_migrations (version, filename, checksum) VALUES ($1, $2, $3)",
        [m.version, m.filename, m.checksum],
      );
    }
    await client.query("COMMIT");
    return {
      applied: pending.map((m) => m.filename),
      alreadyApplied: available.slice(0, applied.length).map((m) => m.filename),
      latestVersion: available.at(-1)?.version ?? null,
    };
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }
}
