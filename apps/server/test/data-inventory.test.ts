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

/** Columns of every table the migrations leave, applying ADD, DROP and RENAME in file order. */
function schemaColumns(): Map<string, string[]> {
  const tables = new Map<string, Set<string>>();
  const statement =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([\s\S]*?)\n\);|ALTER\s+TABLE\s+(\w+)([^;]*);|DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)/gi;
  for (const m of readMigrations()) {
    const sql = m.sql.replace(/--.*$/gm, "");
    for (const [, created, body, altered, clauses, dropped] of sql.matchAll(statement)) {
      if (created !== undefined && body !== undefined) {
        // One definition per comma outside parentheses; table constraints are not columns.
        const definitions = body.split(/,(?![^()]*(?:\([^()]*\)[^()]*)*\))/);
        const names = definitions
          .map((d) => d.trim().split(/\s+/)[0] ?? "")
          .filter(
            (n) => !/^(|PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT|EXCLUDE|LIKE)(\(|$)/i.test(n),
          );
        tables.set(created, new Set(names));
      }
      if (altered !== undefined && clauses !== undefined) {
        // `ADD name type` without the COLUMN keyword would slip past the parser.
        expect(clauses, m.filename).not.toMatch(/\bADD\s+(?!COLUMN\b|CONSTRAINT\b)/i);
        const columns = tables.get(altered) ?? new Set<string>();
        for (const [, name] of clauses.matchAll(
          /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi,
        )) {
          columns.add(name ?? "");
        }
        for (const [, name] of clauses.matchAll(/DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?(\w+)/gi)) {
          columns.delete(name ?? "");
        }
        for (const [, from, to] of clauses.matchAll(/RENAME\s+COLUMN\s+(\w+)\s+TO\s+(\w+)/gi)) {
          columns.delete(from ?? "");
          columns.add(to ?? "");
        }
        const renamed = /RENAME\s+TO\s+(\w+)/i.exec(clauses)?.[1];
        tables.delete(altered);
        tables.set(renamed ?? altered, columns);
      }
      if (dropped !== undefined) tables.delete(dropped);
    }
  }
  return new Map([...tables].map(([table, columns]) => [table, [...columns].toSorted()]));
}

/** The second column of the section 2a table: the columns the inventory lists for each table. */
function inventoriedColumns(): Map<string, string[]> {
  const doc = readFileSync(join(ROOT, "docs/DATA-INVENTORY.md"), "utf8");
  const section = doc.split(/^## /m).find((s) => s.startsWith("2a. ")) ?? "";
  return new Map(
    [...section.matchAll(/^\| `([a-z_]+)` \|([^|]*)\|/gm)].map((m) => [
      m[1] ?? "",
      [...(m[2] ?? "").matchAll(/`([a-z0-9_]+)`/g)].map((c) => c[1] ?? "").toSorted(),
    ]),
  );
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

  it("lists every column of every table, so a new one needs a reader and deletion review", () => {
    expect(Object.fromEntries(inventoriedColumns())).toEqual(Object.fromEntries(schemaColumns()));
  });

  it("keeps credential verifier columns inside the auth modules", () => {
    expect(filesMatching(SERVER_SRC, VERIFIER_COLUMNS)).toEqual([
      "company/operator.ts",
      // Only ever overwrites a password hash (a person purge).
      "delete-cli.ts",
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
    // `readCredential` is `readSecretFile` held to the address the key was made for.
    expect(filesMatching(ADAPTERS_SRC, /\bread(?:SecretFile|Credential)\(/)).toEqual([
      "pilot-cli.ts",
      "pilot-client.ts", // the definition
      "pilot-mcp-server.ts",
    ]);
  });
});
