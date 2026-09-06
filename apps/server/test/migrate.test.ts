import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { latestAvailableVersion, readMigrations, MIGRATIONS_DIR } from "../src/migrate.js";

/** Offline checks on migration discovery. Applying them needs a real database. */
describe("migration discovery", () => {
  it("reads the shipped migrations in version order", () => {
    const all = readMigrations();
    expect(all.length).toBeGreaterThan(0);
    expect(all.map((m) => m.version)).toEqual(all.map((m) => m.version).toSorted());
    expect(all[0]?.filename).toBe("0001_projects.sql");
  });

  it("checksums each file so an applied migration cannot be edited unnoticed", () => {
    const all = readMigrations();
    for (const m of all) expect(m.checksum).toMatch(/^[a-f0-9]{64}$/);
    const dir = mkdtempSync(join(tmpdir(), "cocurrent-mig-"));
    writeFileSync(join(dir, "0001_projects.sql"), `${all[0]?.sql ?? ""}-- edited\n`);
    expect(readMigrations(dir)[0]?.checksum).not.toBe(all[0]?.checksum);
  });

  it("reports the latest available version", () => {
    expect(latestAvailableVersion()).toBe(readMigrations().at(-1)?.version);
  });

  it("returns null when a directory holds no migrations", () => {
    expect(latestAvailableVersion(mkdtempSync(join(tmpdir(), "cocurrent-empty-")))).toBeNull();
  });

  it("rejects a filename that does not carry an ordering prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "cocurrent-bad-"));
    writeFileSync(join(dir, "add_projects.sql"), "SELECT 1;");
    expect(() => readMigrations(dir)).toThrow(/0001_name\.sql/);
  });

  it("resolves its directory relative to the built module, not the process cwd", () => {
    expect(MIGRATIONS_DIR).toMatch(/migrations\/$/);
  });
});
