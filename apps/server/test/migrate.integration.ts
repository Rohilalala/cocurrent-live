import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import { migrate, readAppliedMigrations, readMigrations } from "../src/migrate.js";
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
