import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { person, rowHashes, seed } from "./support/tenant-seed.js";

/** CC-021: the manual rollback written in migration 0022 works, and 0022 applies again after it. */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const rollback = () =>
  readFileSync(new URL("../migrations/0022_deletion.sql", import.meta.url), "utf8")
    .split("-- BEGIN ROLLBACK\n")[1]!
    .split("-- END ROLLBACK")[0]!
    .replace(/^-- ?/gm, "");

describe.skipIf(DATABASE_URL === "")("rollback of migration 0022, then migrate again", () => {
  let pool: Pool;
  const root = mkdtempSync(join(tmpdir(), "cc021-rollback-"));

  beforeAll(() => {
    pool = createPool(DATABASE_URL)!;
  });
  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    await pool?.end();
  });

  const rows = async () => {
    const { cocurrent_migrations: _, ...rest } = await rowHashes(pool);
    return rest;
  };

  test.each(["empty", "filled"])(
    "on an %s database",
    async (state) => {
      await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
      await pool.query("CREATE SCHEMA public");
      await migrate(pool);
      if (state === "filled") {
        const shared = randomUUID();
        await person(pool, shared, "sharedperson");
        await seed(pool, root, "north", shared);
      }
      const before = await rows();
      await pool.query(rollback());
      const plain = await pool.query(
        "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'pilot_projects'",
      );
      expect(plain.rowCount).toBe(1);
      await migrate(pool);
      expect(await rows()).toEqual(before);
    },
    60_000,
  );
});
