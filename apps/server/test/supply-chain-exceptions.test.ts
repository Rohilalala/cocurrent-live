import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

/**
 * CC-039. An accepted advisory carries a date in docs/SUPPLY-CHAIN.md, and nothing read it: two
 * expired on 2026-10-20 and were found two months later. This fails on the first run after a date.
 * The fix is the update, or a reviewed new date, never a change here.
 */

const HEADER = "| ID | Covers | Basis | Owner | Expires |";

/** IDs whose last valid day is before `today` (YYYY-MM-DD). Throws on a table it cannot read. */
function expired(markdown: string, today: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.indexOf(HEADER);
  if (start === -1) throw new Error(`no exceptions table headed "${HEADER}"`);
  const late: string[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").map((cell) => cell.trim());
    const id = cells[1] ?? "";
    const date = /^\d{4}-\d{2}-\d{2}/.exec(cells.at(-2) ?? "")?.[0];
    if (date === undefined || Number.isNaN(Date.parse(date))) {
      throw new Error(`exception ${id} has no expiry date (YYYY-MM-DD first in the last column)`);
    }
    if (date < today) late.push(id);
  }
  return late;
}

const table = (...rows: string[]) =>
  ["### Exceptions", "", HEADER, "|---|---|---|---|---|", ...rows].join("\n");
const row = (id: string, expires: string) => `| ${id} | an advisory | why | who | ${expires} |`;

describe("dependency advisory exceptions", () => {
  test("none in docs/SUPPLY-CHAIN.md has expired", () => {
    const doc = readFileSync(join(import.meta.dirname, "../../../docs/SUPPLY-CHAIN.md"), "utf8");
    expect(expired(doc, new Date().toISOString().slice(0, 10))).toEqual([]);
  });

  test("an expired row is named, on the day after its date and not before", () => {
    const doc = table(row("SC-EX-8", "2026-10-20, or earlier"), row("SC-EX-9", "2027-01-31"));
    expect(expired(doc, "2026-10-20")).toEqual([]);
    expect(expired(doc, "2026-10-21")).toEqual(["SC-EX-8"]);
    expect(expired(doc, "2027-02-01")).toEqual(["SC-EX-8", "SC-EX-9"]);
    expect(expired(table(), "2999-01-01")).toEqual([]);
  });

  test("a table that cannot be read fails instead of passing", () => {
    expect(() => expired("no table here", "2026-01-01")).toThrow("no exceptions table");
    for (const bad of ["soon", "", "2026-13-40"]) {
      expect(() => expired(table(row("SC-EX-8", bad)), "2026-01-01")).toThrow("SC-EX-8");
    }
  });
});
