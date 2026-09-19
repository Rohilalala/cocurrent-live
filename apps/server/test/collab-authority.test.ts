import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M2 authority boundary, checked offline. Who appoints a designated lead is HD-A and the human
 * approval surface is HD-D; until those are decided, no production code may write a lead row and
 * nothing outside src/collab may reach the approval functions. Tests insert leads with labelled
 * SQL fixtures only. When HD-A or HD-D is decided, change this test deliberately.
 */

const SRC = join(import.meta.dirname, "../src");
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ path: relative(SRC, join(SRC, f)), text: readFileSync(join(SRC, f), "utf8") }));

describe("designated-lead authority has no production writer or surface (HD-A, HD-D)", () => {
  it("no source file inserts, updates or deletes a lead row", () => {
    const writers = files.filter((f) =>
      /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+collab_project_leads\b/i.test(f.text),
    );
    expect(writers.map((f) => f.path)).toEqual([]);
  });

  it("nothing outside src/collab imports the approval module", () => {
    const importers = files.filter(
      (f) => !f.path.startsWith("collab/") && /collab\/spec(\.js)?["']/.test(f.text),
    );
    expect(importers.map((f) => f.path)).toEqual([]);
  });
});

describe("room join policy stays undecided in production (HD-B)", () => {
  it("no production entry point passes a join policy to registerPilot", () => {
    const entryPoints = files.filter(
      (f) => f.path !== join("pilot", "routes.ts") && /registerPilot\(/.test(f.text),
    );
    expect(entryPoints.map((f) => f.path).toSorted()).toEqual([
      "demo-server.ts",
      "pilot-serve-cli.ts",
    ]);
    for (const f of entryPoints) expect(f.text, f.path).not.toMatch(/joinPolicy|collab\s*:/);
  });

  it("no source file answers a join with allow", () => {
    const allowing = files.filter((f) => /(=>|return)\s*["']allow["']/.test(f.text));
    expect(allowing.map((f) => f.path)).toEqual([]);
  });

  it("the collaboration surface serves exactly M3's operations, M4's finish, M6's message, messages, plan and ack, and M7's handoff and lifecycle operations, and no approval", async () => {
    const { SERVED_OPERATIONS } = await import("../src/collab/operations.js");
    expect(SERVED_OPERATIONS).toEqual([
      "ack",
      "change",
      "context",
      "contribution.withdraw",
      "define",
      "finish",
      "handoff",
      "handoff.accept",
      "message",
      "messages",
      "pause",
      "plan",
      "project.inspect",
      "project.join",
      "project.leave",
      "resume",
      "status",
      "tasks.inspect",
      "tasks.list",
    ]);
    // No approval, spec, forced-release or removal operation (HD-A, HD-C, HD-D).
    expect(
      SERVED_OPERATIONS.filter((op) => /approve|reject|spec\.|release|remove|configure/.test(op)),
    ).toEqual([]);
  });
});
