import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import {
  migrate,
  migrationLedgerExists,
  readAppliedMigrations,
  readMigrations,
} from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { checkReadiness } from "../src/readiness.js";
import { buildServer } from "../src/server.js";

/**
 * Opt-in: requires COCURRENT_TEST_DATABASE_URL pointing at a DEDICATED, EMPTY,
 * disposable database. When it is unset the suite fails loudly rather than
 * reporting a pass, so a missing prerequisite can never look like evidence.
 *
 *   docker compose -p cc-aditya -f infra/compose.yaml up -d
 *   COCURRENT_TEST_DATABASE_URL=postgresql://... pnpm test:integration
 */
const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe("integration prerequisites", () => {
  it("has a dedicated test database configured", () => {
    expect(
      DATABASE_URL,
      "COCURRENT_TEST_DATABASE_URL is not set; this gate did not run against a database",
    ).not.toBe("");
  });
});

describe.runIf(DATABASE_URL !== "")("readiness probes without mutating", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
  });

  afterAll(async () => {
    await pool.end();
  });

  async function tableNames(): Promise<string[]> {
    const res = await pool.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    return res.rows.map((r) => r.tablename);
  }

  it("reports not-ready on an unmigrated database", async () => {
    const report = await checkReadiness({ problems: [], pool });
    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.name === "migrations")?.detail).toContain("ledger absent");
  });

  it("creates no database objects while probing", async () => {
    // A readiness probe that quietly ran CREATE TABLE would mutate the very
    // database it claims to be inspecting.
    expect(await tableNames()).toEqual([]);
    await checkReadiness({ problems: [], pool });
    await checkReadiness({ problems: [], pool });
    expect(await tableNames()).toEqual([]);

    const client = await pool.connect();
    try {
      expect(await migrationLedgerExists(client)).toBe(false);
    } finally {
      client.release();
    }
  });

  it("serves /readyz as 503 before any migration has been applied", async () => {
    const { config } = loadConfig({ COCURRENT_DATABASE_URL: DATABASE_URL });
    const app = buildServer({ config, problems: [], pool });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect((res.json() as { status: string }).status).toBe("not_ready");
    } finally {
      await app.close();
    }
    expect(await tableNames()).toEqual([]);
  });
});

describe.runIf(DATABASE_URL !== "")("migrations against an empty database", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    // Prove the database really is empty before claiming the harness created it.
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("applies every shipped migration to an empty schema", async () => {
    const result = await migrate(pool);
    expect(result.applied).toEqual(readMigrations().map((m) => m.filename));
    expect(result.alreadyApplied).toEqual([]);
    expect(result.latestVersion).toBe(readMigrations().at(-1)?.version);
  });

  it("creates the table the migration declares", async () => {
    const res = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'",
    );
    expect(res.rows.map((r) => r.column_name).toSorted()).toEqual([
      "active_spec_revision",
      "configuration_revision",
      "created_at",
      "epoch_id",
      "id",
      "lead_member_id",
      "name",
      "updated_at",
    ]);
  });

  it("enforces the declared identifier and revision constraints", async () => {
    await pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $2, $3)", [
      "proj.one",
      "Cocurrent Pilot",
      "member.lead",
    ]);
    await expect(
      pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1,$2,$3)", [
        "1-bad-id",
        "Other",
        "member.lead",
      ]),
    ).rejects.toThrow();
    await expect(
      pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1,$2,$3)", [
        "proj.two",
        "cocurrent pilot",
        "member.lead",
      ]),
    ).rejects.toThrow();
  });

  it("is idempotent when run a second time", async () => {
    const again = await migrate(pool);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(readMigrations().map((m) => m.filename));
  });

  it("refuses to run when an applied migration file was edited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cocurrent-tamper-"));
    const first = readMigrations()[0]!;
    writeFileSync(join(dir, first.filename), `${first.sql}\n-- edited after apply\n`);
    await expect(migrate(pool, dir)).rejects.toThrow(/append-only/);
  });

  it("records the applied versions with their checksums", async () => {
    const client = await pool.connect();
    try {
      const applied = await readAppliedMigrations(client);
      expect(applied.map((a) => a.version)).toEqual(readMigrations().map((m) => m.version));
      for (const row of applied) expect(row.checksum).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      client.release();
    }
  });

  it("reports ready once configuration, database and schema are all present", async () => {
    const report = await checkReadiness({ problems: [], pool });
    expect(report.checks.map((c) => `${c.name}:${String(c.ok)}`)).toEqual([
      "config:true",
      "database:true",
      "migrations:true",
    ]);
    expect(report.ready).toBe(true);
  });

  it("serves /readyz as 200 only after migrations have been applied", async () => {
    const { config } = loadConfig({ COCURRENT_DATABASE_URL: DATABASE_URL });
    const app = buildServer({ config, problems: [], pool });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { status: string }).status).toBe("ready");
    } finally {
      await app.close();
    }
  });

  it("fails readiness when the schema is behind the migrations on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cocurrent-ahead-"));
    for (const m of readMigrations()) writeFileSync(join(dir, m.filename), m.sql);
    writeFileSync(join(dir, "9999_future.sql"), "SELECT 1;");
    const report = await checkReadiness({ problems: [], pool, migrationsDir: dir });
    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.name === "migrations")?.detail).toContain("expected 9999");
  });

  it("fails readiness against an unreachable database without leaking the URL", async () => {
    const dead = createPool("postgresql://nobody:nobody@127.0.0.1:1/none")!;
    try {
      const report = await checkReadiness({ problems: [], pool: dead });
      expect(report.ready).toBe(false);
      const detail = report.checks.find((c) => c.name === "database")?.detail ?? "";
      expect(detail).not.toContain("nobody");
      expect(detail).not.toContain("127.0.0.1");
    } finally {
      await dead.end();
    }
  });
});

/** The real shipped migrations, as plain fixture inputs. */
function shipped(): Array<{ filename: string; sql: string }> {
  return readMigrations().map((m) => ({ filename: m.filename, sql: m.sql }));
}

/** The next free version after the shipped head, zero-padded. */
function nextVersion(): string {
  const head = readMigrations().at(-1)?.version ?? "0000";
  return String(Number(head) + 1).padStart(4, "0");
}

/** A temp directory holding the given migration files. */
function fixture(files: Array<{ filename: string; sql: string }>): string {
  const dir = mkdtempSync(join(tmpdir(), "cocurrent-hist-"));
  for (const f of files) writeFileSync(join(dir, f.filename), f.sql);
  return dir;
}

describe.runIf(DATABASE_URL !== "")("append-only history enforcement", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("fails readiness when an applied migration's contents drifted", async () => {
    const dir = fixture(shipped().map((f) => ({ ...f, sql: `${f.sql}\n-- edited after apply\n` })));
    const report = await checkReadiness({ problems: [], pool, migrationsDir: dir });
    expect(report.ready).toBe(false);
    const detail = report.checks.find((c) => c.name === "migrations")?.detail ?? "";
    expect(detail).toContain("CHECKSUM_MISMATCH");
  });

  it("fails readiness when applied history is missing even though the latest version matches", async () => {
    // 0000 is absent from the ledger, so position 0 disagrees while the highest
    // version on both sides is still 0001. A max-version check would pass here.
    const dir = fixture([{ filename: "0000_earlier.sql", sql: "SELECT 1;" }, ...shipped()]);
    const report = await checkReadiness({ problems: [], pool, migrationsDir: dir });
    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.name === "migrations")?.detail).toContain(
      "VERSION_MISMATCH",
    );
  });

  it("fails readiness when an applied migration was renamed", async () => {
    const first = readMigrations()[0]!;
    const dir = fixture([{ filename: "0001_projects_renamed.sql", sql: first.sql }]);
    const report = await checkReadiness({ problems: [], pool, migrationsDir: dir });
    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.name === "migrations")?.detail).toContain(
      "FILENAME_MISMATCH",
    );
  });

  it("refuses to migrate when an applied migration is absent from the source", async () => {
    const empty = mkdtempSync(join(tmpdir(), "cocurrent-empty-src-"));
    await expect(migrate(pool, empty)).rejects.toThrow(/append-only/);
    const report = await checkReadiness({ problems: [], pool, migrationsDir: empty });
    expect(report.ready).toBe(false);
  });

  it("refuses to apply a new migration below the applied head", async () => {
    const dir = fixture([{ filename: "0000_backfill.sql", sql: "SELECT 1;" }, ...shipped()]);
    await expect(migrate(pool, dir)).rejects.toThrow(/append-only/);
    const client = await pool.connect();
    try {
      const applied = await readAppliedMigrations(client);
      // The shipped set grows as migrations are appended; assert against it
      // rather than against a version number frozen when 0001 was the only file.
      expect(applied.map((a) => a.version)).toEqual(readMigrations().map((m) => m.version));
    } finally {
      client.release();
    }
  });

  it("refuses a source tree with duplicate version identities", async () => {
    const dir = fixture([...shipped(), { filename: "0001_duplicate.sql", sql: "SELECT 1;" }]);
    await expect(migrate(pool, dir)).rejects.toThrow(/DUPLICATE|more than one file/i);
  });

  it("rolls back a failed append and leaves the ledger untouched", async () => {
    const dir = fixture([
      ...shipped(),
      { filename: `${nextVersion()}_broken.sql`, sql: "CREATE TABLE ;" },
    ]);
    await expect(migrate(pool, dir)).rejects.toThrow();
    const client = await pool.connect();
    try {
      const applied = await readAppliedMigrations(client);
      // The shipped set grows as migrations are appended; assert against it
      // rather than against a version number frozen when 0001 was the only file.
      expect(applied.map((a) => a.version)).toEqual(readMigrations().map((m) => m.version));
    } finally {
      client.release();
    }
    const res = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='public' AND tablename='appended'",
    );
    expect(res.rows[0]?.n).toBe("0");
  });

  it("runs a migration without the pool's 15 s statement bound", async () => {
    // Raises only when the bound is lifted, so this probe is rolled back and the ledger untouched.
    const dir = fixture([
      ...shipped(),
      {
        filename: `${nextVersion()}_unbounded.sql`,
        sql: "DO $$ BEGIN IF current_setting('statement_timeout') = '0' THEN RAISE EXCEPTION 'unbounded'; END IF; END $$;",
      },
    ]);
    await expect(migrate(pool, dir)).rejects.toThrow(/unbounded/);
  });

  it("still accepts a genuine later append", async () => {
    // Numbered past the shipped head, so appending a real migration never
    // collides with this fixture.
    const appended = `${nextVersion()}_appended.sql`;
    const dir = fixture([
      ...shipped(),
      { filename: appended, sql: "CREATE TABLE appended (id TEXT PRIMARY KEY);" },
    ]);
    const result = await migrate(pool, dir);
    expect(result.applied).toEqual([appended]);
    expect(result.alreadyApplied).toEqual(shipped().map((m) => m.filename));

    const rerun = await migrate(pool, dir);
    expect(rerun.applied).toEqual([]);

    const report = await checkReadiness({ problems: [], pool, migrationsDir: dir });
    expect(report.ready).toBe(true);
  });
});
