import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M2 authority boundary, checked offline. Who appoints a designated lead is HD-A (closed by
 * docs/company-dashboard D3: company/approver.ts is the one writer of a lead row) and the human
 * approval surface is HD-D (closed by D2: only company/review.ts reaches the deciding functions).
 * Tests still insert leads with labelled SQL fixtures.
 */

const SRC = join(import.meta.dirname, "../src");
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ path: relative(SRC, join(SRC, f)), text: readFileSync(join(SRC, f), "utf8") }));

/** The one route module each deciding function may be imported by. */
const deciderModule = (name: string) =>
  name === "approveConfiguredCheck" ? "company/checks.ts" : "company/review.ts";

describe("designated-lead authority has no production writer or surface (HD-A, HD-D)", () => {
  it("only the company approver module inserts, updates or deletes a lead row", () => {
    // HD-A is closed by docs/company-dashboard D3: a company admin appoints the approver in the
    // dashboard, and a membership change clears the slot, both through company/approver.ts.
    const writers = files.filter((f) =>
      /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+collab_project_leads\b/i.test(f.text),
    );
    expect(writers.map((f) => f.path)).toEqual(["company/approver.ts"]);
  });

  it("only the company dashboard reaches the approved-spec module, and only its review routes decide", () => {
    // D2 (docs/company-dashboard/SPEC.md) closes HD-D: a human approves or rejects in the
    // dashboard, with a password, through company/review.ts. Nothing else outside src/collab may
    // import spec.ts, and nothing else may import a deciding function.
    const imports = files
      .filter((f) => !f.path.startsWith("collab/"))
      .flatMap((f) =>
        [...f.text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][./]*collab\/spec(?:\.js)?["']/g)]
          .flatMap((m) => (m[1] ?? "").split(","))
          .map((name) => name.replace(/^\s*type\s+/, "").trim())
          .filter((name) => name !== "")
          .map((name) => ({ path: f.path, name })),
      );
    expect(imports.filter((i) => !i.path.startsWith("company/"))).toEqual([]);
    const deciding = imports.filter((i) =>
      ["approveSpecProposal", "rejectSpecProposal", "approveConfiguredCheck"].includes(i.name),
    );
    // Each decision has one route module, and each asks for the approver's password.
    expect(deciding.filter((i) => i.path !== deciderModule(i.name))).toEqual([]);
    const otherImports = files.filter(
      (f) =>
        !f.path.startsWith("collab/") &&
        /collab\/spec(\.js)?["']/.test(f.text) &&
        !/import\s*\{[^}]*\}\s*from\s*["'][./]*collab\/spec(\.js)?["']/.test(f.text),
    );
    expect(otherImports.map((f) => f.path)).toEqual([]);
  });
});

// HD-B is closed by docs/company-dashboard D9: production joins follow the project's room
// settings (settingsJoinPolicy). No entry point may pass another policy, and none answers "allow"
// without looking. CC-005: the shipped entry point names that policy explicitly beside its
// verification; the demo entry point still passes no collaboration block at all.
describe("room joins in production follow the project's settings (HD-B, D9)", () => {
  it("no production entry point passes a join policy other than settingsJoinPolicy", () => {
    const entryPoints = files.filter(
      (f) => f.path !== join("pilot", "routes.ts") && /registerPilot\(/.test(f.text),
    );
    expect(entryPoints.map((f) => f.path).toSorted()).toEqual([
      "demo-server.ts",
      "pilot-serve-cli.ts",
    ]);
    const demo = entryPoints.find((f) => f.path === "demo-server.ts");
    expect(demo?.text).not.toMatch(/joinPolicy|collab\s*:/);
    const shipped = entryPoints.find((f) => f.path === "pilot-serve-cli.ts")?.text ?? "";
    const policies = [...shipped.matchAll(/joinPolicy\s*:\s*([^,\n]+)/g)].map((m) => m[1]);
    expect(policies).toEqual(["settingsJoinPolicy(pool)"]);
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
