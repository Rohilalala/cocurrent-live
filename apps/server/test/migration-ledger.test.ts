import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readMigrations } from "../src/migrate.js";

/**
 * CC-014: a migration that may already be applied somewhere is never edited, renamed, reordered or
 * removed. docs/release/MIGRATIONS.sha256 records every shipped file in `shasum -a 256` format
 * (`cd apps/server/migrations && shasum -a 256 -c ../../../docs/release/MIGRATIONS.sha256`).
 * Adding a migration means appending its line there in the same change; changing a recorded line
 * is never the fix.
 */
const LEDGER = new URL("../../../docs/release/MIGRATIONS.sha256", import.meta.url);

const recorded = readFileSync(LEDGER, "utf8")
  .trim()
  .split("\n")
  .map((line) => {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (match === null) throw new Error(`malformed ledger line: ${line}`);
    return { checksum: match[1], filename: match[2] };
  });

describe("recorded migration checksums", () => {
  const onDisk = readMigrations().map((m) => ({ checksum: m.checksum, filename: m.filename }));

  it("every recorded migration is still on disk, in order, byte for byte", () => {
    expect(onDisk.slice(0, recorded.length)).toEqual(recorded);
  });

  it("every migration on disk is recorded (append its line to docs/release/MIGRATIONS.sha256)", () => {
    expect(onDisk.slice(recorded.length).map((m) => m.filename)).toEqual([]);
  });
});
