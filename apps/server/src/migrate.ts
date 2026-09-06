import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";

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

export interface AppliedMigration {
  readonly version: string;
  readonly filename: string;
  readonly checksum: string;
}

export async function readAppliedMigrations(client: PoolClient): Promise<AppliedMigration[]> {
  await client.query(CREATE_TABLE);
  const res = await client.query<AppliedMigration>(
    "SELECT version, filename, checksum FROM cocurrent_migrations ORDER BY version",
  );
  return res.rows;
}

export interface MigrateResult {
  readonly applied: string[];
  readonly alreadyApplied: string[];
  readonly latestVersion: string | null;
}

/**
 * Applies every pending migration inside one transaction. A checksum mismatch
 * on an already-applied file aborts before any DDL runs.
 */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  const available = readMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
    const applied = await readAppliedMigrations(client);
    const byVersion = new Map(applied.map((a) => [a.version, a]));

    for (const m of available) {
      const previous = byVersion.get(m.version);
      if (previous !== undefined && previous.checksum !== m.checksum) {
        throw new Error(
          `migration ${m.filename} changed after it was applied ` +
            `(recorded ${previous.checksum.slice(0, 12)}, on disk ${m.checksum.slice(0, 12)}); ` +
            "migrations are append-only",
        );
      }
    }

    const pending = available.filter((m) => !byVersion.has(m.version));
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
      alreadyApplied: available.filter((m) => byVersion.has(m.version)).map((m) => m.filename),
      latestVersion: available.at(-1)?.version ?? null,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
