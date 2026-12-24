import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { person, rowHashes, seed, type Tenant } from "./support/tenant-seed.js";

/**
 * CC-024: hostile ids and paths given to the operator commands (export, delete, expire), as the
 * built commands, over two seeded companies. What the other suites already hold is not repeated:
 * export.integration.ts (links and paths out of the data directory, an existing --out),
 * expiry.integration.ts and deletion.integration.ts (the wrong data directory, and for a purge a
 * linked room store or upload folder).
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const cli = (name: string) => fileURLToPath(new URL(`../dist/${name}-cli.js`, import.meta.url));

describe.skipIf(DATABASE_URL === "")("CC-024 operator command inputs", () => {
  let pool: Pool;
  let root: string;
  let dataDir: string;
  let north: Tenant;
  const shared = randomUUID();
  let n = 0;
  const target = () => join(root, `out-${String((n += 1))}`);

  const run = (name: string, args: string[]) =>
    spawnSync(process.execPath, [cli(name), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        COCURRENT_DATABASE_URL: DATABASE_URL,
        COCURRENT_PILOT_DATA_DIR: dataDir,
      },
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    root = realpathSync(mkdtempSync(join(tmpdir(), "cc024-cli-")));
    dataDir = join(root, "data");
    await person(pool, shared, "sharedperson");
    north = await seed(pool, dataDir, "north", shared);
    await seed(pool, dataDir, "south", shared);
  }, 60_000);

  afterAll(async () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await pool?.end();
  });

  test("an id that is no UUID, or is another kind's, changes nothing and writes nothing", async () => {
    // Closed, so that a deletion is refused for the id alone.
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    const before = await rowHashes(pool);
    const traversal = [
      "../../etc",
      `${north.project}/../${north.org}`,
      `${north.project}\n`,
      "%00",
    ];
    for (const id of traversal) {
      const out = target();
      expect([id, run("export", ["--project", id, "--out", out]).status]).toEqual([id, 2]);
      expect(existsSync(out)).toBe(false);
      expect([id, run("delete", ["purge", "--project", id, "--apply"]).status]).toEqual([id, 1]);
    }
    // A real id under the wrong flag: a company is not a project, a project is no person.
    for (const [kind, id] of [
      ["project", north.org],
      ["company", north.project],
      ["person", north.org],
    ] as const) {
      const out = target();
      expect([kind, run("export", [`--${kind}`, id, "--out", out]).status]).toEqual([kind, 1]);
      expect(existsSync(out)).toBe(false);
      expect([kind, run("delete", ["mark", `--${kind}`, id, "--apply"]).status]).toEqual([kind, 1]);
    }
    expect(await rowHashes(pool)).toEqual(before);
    // Positive control: the same commands with an id of the right kind.
    const out = target();
    const exported = run("export", ["--project", north.project, "--out", out]);
    expect(exported.status, exported.stderr).toBe(0);
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
    const planned = run("delete", ["mark", "--project", north.project]);
    expect(planned.status, planned.stderr).toBe(0);
  }, 60_000);

  test("expiry follows no link: not a linked room store, and not a link inside a store", async () => {
    const store = join(dataDir, "collab", north.ws, "blobs");
    const outside = join(root, "outside");
    mkdirSync(outside);
    const kept = join(outside, "kept");
    const old = new Date(Date.now() - 30 * 86_400_000);
    writeFileSync(kept, "not the store's");
    utimesSync(kept, old, old);
    const stale = join(store, "d".repeat(64));
    writeFileSync(stale, "nothing names this");
    utimesSync(stale, old, old);
    symlinkSync(kept, join(store, "e".repeat(64)));

    // The whole store moved away behind a link: refused before anything is changed.
    const moved = join(root, "moved");
    renameSync(store, moved);
    symlinkSync(moved, store);
    const before = await rowHashes(pool);
    const refused = run("expire", ["--days", "1", "--apply"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("linked elsewhere");
    expect(await rowHashes(pool)).toEqual(before);
    expect(existsSync(join(moved, "d".repeat(64)))).toBe(true);
    rmSync(store);
    renameSync(moved, store);

    // Positive control: with the store in its place the old unnamed file goes; the link's target
    // does not.
    const ran = run("expire", ["--days", "1", "--apply"]);
    expect(ran.status, ran.stderr).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  }, 60_000);
});
