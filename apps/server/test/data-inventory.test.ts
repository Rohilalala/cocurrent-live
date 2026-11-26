import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readMigrations } from "../src/migrate.js";

/**
 * CC-021: docs/DATA-INVENTORY.md must not drift from the schema, and credential verifiers must stay
 * inside the auth modules (never in a model-visible builder). Read-only source checks; offline.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SERVER_SRC = join(ROOT, "apps/server/src");
const ADAPTERS_SRC = join(ROOT, "packages/adapters/src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
    .map((f) => join(dir, f));
}

/** Tables and views alive after every migration, applying renames in file order. */
function schemaObjects(): Set<string> {
  const live = new Set<string>(["cocurrent_migrations"]); // the harness ledger (migrate.ts)
  const statement =
    /CREATE\s+(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_]+)|ALTER\s+TABLE\s+([a-z_]+)\s+RENAME\s+TO\s+([a-z_]+)|DROP\s+(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?([a-z_]+)/gi;
  for (const m of readMigrations()) {
    for (const [, created, from, to, dropped] of m.sql.matchAll(statement)) {
      if (created !== undefined) live.add(created);
      if (from !== undefined && to !== undefined) {
        live.delete(from);
        live.add(to);
      }
      if (dropped !== undefined) live.delete(dropped);
    }
  }
  return live;
}

/** Names in the first column of the section 2 tables of the inventory. */
function inventoriedTables(): Set<string> {
  const doc = readFileSync(join(ROOT, "docs/DATA-INVENTORY.md"), "utf8");
  const section = doc.split(/^## /m).find((s) => s.startsWith("2. PostgreSQL")) ?? "";
  return new Set([...section.matchAll(/^\| `([a-z_]+)`/gm)].map((m) => m[1] ?? ""));
}

const VERIFIER_COLUMNS = /\b(password_hash|token_sha256|credential_sha256|poll_secret_sha256)\b/;

function filesMatching(dir: string, pattern: RegExp): string[] {
  return tsFiles(dir)
    .filter((f) => pattern.test(readFileSync(f, "utf8")))
    .map((f) => relative(dir, f))
    .toSorted();
}

describe("data inventory (docs/DATA-INVENTORY.md)", () => {
  it("lists every table and view the migrations create, and nothing they do not", () => {
    const schema = [...schemaObjects()].toSorted();
    const listed = [...inventoriedTables()].toSorted();
    expect(
      schema.filter((t) => !listed.includes(t)),
      "missing from the inventory",
    ).toEqual([]);
    expect(
      listed.filter((t) => !schema.includes(t)),
      "not created by any migration",
    ).toEqual([]);
  });

  it("keeps credential verifier columns inside the auth modules", () => {
    expect(filesMatching(SERVER_SRC, VERIFIER_COLUMNS)).toEqual([
      "company/operator.ts",
      "pilot-bootstrap-cli.ts",
      "pilot/auth.ts",
      "pilot/routes.ts",
    ]);
  });

  it("never names a verifier column in a model-visible context builder", () => {
    for (const builder of ["pilot/context.ts", "collab/delivery.ts", "company/delivery.ts"]) {
      expect(readFileSync(join(SERVER_SRC, builder), "utf8")).not.toMatch(VERIFIER_COLUMNS);
    }
  });

  it("reads the stored device credential only to authenticate requests", () => {
    expect(filesMatching(ADAPTERS_SRC, /\breadSecretFile\(/)).toEqual([
      "pilot-cli.ts",
      "pilot-client.ts", // the definition
      "pilot-mcp-server.ts",
    ]);
  });
});
