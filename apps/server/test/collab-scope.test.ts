import { describe, expect, it } from "vitest";
import {
  ScopeInputError,
  claimsFor,
  compareScope,
  parseScope,
  type OtherClaim,
} from "../src/collab/scope.js";

/**
 * M3 claim admission, pure half (docs/mcp-collaboration/PLAN.md §7.3). Symbol keys and shapes are
 * the rules reviewed in 56b2ead; paths use @cocurrent/analysis patterns, as the plan requires.
 */

const scope = (over: Partial<Parameters<typeof parseScope>[0]> = {}) =>
  parseScope({
    plannedPaths: [],
    contractIds: [],
    consumesContractIds: [],
    interfaces: [],
    ...over,
  });

/** Other participants' claims, as the room would hold them. */
function theirs(
  over: Partial<Parameters<typeof parseScope>[0]>,
  participantId = "p-other",
): OtherClaim[] {
  return claimsFor(scope(over)).map((claim, index) => ({
    ...claim,
    claimId: `c-${participantId}-${String(index)}`,
    participantId,
    revision: 1,
  }));
}

const codes = (conflicts: readonly { code: string; severity: string }[]) =>
  conflicts.map((c) => `${c.severity}:${c.code}`);

describe("the §7.3 conflict table", () => {
  it("exclusive paths that can select a common file block", () => {
    const mine = claimsFor(scope({ plannedPaths: ["src/producer/api.ts"] }));
    expect(codes(compareScope(mine, theirs({ plannedPaths: ["src/producer/**"] })))).toEqual([
      "blocking:SCOPE_CONFLICT",
    ]);
    expect(codes(compareScope(mine, theirs({ plannedPaths: ["src/consumer/**"] })))).toEqual([]);
  });

  it("path overlap is segment-aware", () => {
    const mine = claimsFor(scope({ plannedPaths: ["apps/server/**"] }));
    expect(compareScope(mine, theirs({ plannedPaths: ["apps/server-readiness/**"] }))).toEqual([]);
    expect(codes(compareScope(mine, theirs({ plannedPaths: ["apps/server/src/**"] })))).toEqual([
      "blocking:SCOPE_CONFLICT",
    ]);
  });

  it("two participants changing one contract block", () => {
    const mine = claimsFor(scope({ contractIds: ["ctr.email"] }));
    expect(codes(compareScope(mine, theirs({ contractIds: ["ctr.email"] })))).toEqual([
      "blocking:SCOPE_CONFLICT",
    ]);
  });

  it("consuming a contract another participant changes is a contract_dependency warning", () => {
    const mine = claimsFor(scope({ consumesContractIds: ["ctr.email"] }));
    expect(codes(compareScope(mine, theirs({ contractIds: ["ctr.email"] })))).toEqual([
      "warning:contract_dependency",
    ]);
  });

  it("consume against consume, and change against their consumption, are not conflicts", () => {
    const consume = claimsFor(scope({ consumesContractIds: ["ctr.email"] }));
    expect(compareScope(consume, theirs({ consumesContractIds: ["ctr.email"] }))).toEqual([]);
    const change = claimsFor(scope({ contractIds: ["ctr.email"] }));
    expect(compareScope(change, theirs({ consumesContractIds: ["ctr.email"] }))).toEqual([]);
  });

  it("one interface with the same shape is a shared_interface warning; a different shape blocks", () => {
    const mine = claimsFor(scope({ interfaces: [{ symbol: "User#id", shape: "string" }] }));
    expect(
      codes(compareScope(mine, theirs({ interfaces: [{ symbol: "User#id", shape: "string" }] }))),
    ).toEqual(["warning:shared_interface"]);
    expect(
      codes(compareScope(mine, theirs({ interfaces: [{ symbol: "User#id", shape: "number" }] }))),
    ).toEqual(["blocking:INCOMPATIBLE_INTERFACE"]);
    // Scope is part of the identity: a same-named symbol elsewhere is not the same symbol.
    expect(
      compareScope(mine, theirs({ interfaces: [{ symbol: "Invoice#id", shape: "number" }] })),
    ).toEqual([]);
  });

  it("reports every conflict, blocking first, in a stable order naming the other claim", () => {
    const mine = claimsFor(
      scope({
        plannedPaths: ["src/**"],
        consumesContractIds: ["ctr.email"],
        interfaces: [{ symbol: "User#id", shape: "string" }],
      }),
    );
    const other = theirs({
      plannedPaths: ["src/producer/**"],
      contractIds: ["ctr.email"],
      interfaces: [{ symbol: "User#id", shape: "number" }],
    });
    const first = compareScope(mine, other);
    expect(codes(first)).toEqual([
      "blocking:INCOMPATIBLE_INTERFACE",
      "blocking:SCOPE_CONFLICT",
      "warning:contract_dependency",
    ]);
    expect(compareScope(mine, other.toReversed())).toEqual(first);
    for (const conflict of first) {
      expect(conflict.participantId).toBe("p-other");
      expect(conflict.claimId).toMatch(/^c-p-other-/);
    }
  });
});

describe("declared scope parsing", () => {
  it("normalizes sets so identical declarations produce identical claims", () => {
    const a = scope({
      plannedPaths: ["src/b/**", "src/a.ts", "src/b/**"],
      contractIds: ["ctr.b", "ctr.a"],
      interfaces: [
        { symbol: "B#x", shape: "string" },
        { symbol: "A#x", shape: "number" },
      ],
    });
    const b = scope({
      plannedPaths: ["src/a.ts", "src/b/**"],
      contractIds: ["ctr.a", "ctr.b"],
      interfaces: [
        { symbol: "A#x", shape: "number" },
        { symbol: "B#x", shape: "string" },
      ],
    });
    expect(a).toEqual(b);
    expect(claimsFor(a)).toEqual(claimsFor(b));
  });

  it.each([
    ["an absolute path", { plannedPaths: ["/etc/passwd"] }],
    ["a traversal", { plannedPaths: ["src/../secrets"] }],
    ["an unsupported pattern", { plannedPaths: ["src/*.ts"] }],
    ["a bare symbol name", { interfaces: [{ symbol: "userId", shape: "string" }] }],
    [
      "a symbol key over 120 characters",
      { interfaces: [{ symbol: `A#${"x".repeat(119)}`, shape: "s" }] },
    ],
    ["a shape over 1000 characters", { interfaces: [{ symbol: "A#x", shape: "s".repeat(1001) }] }],
    ["an empty shape", { interfaces: [{ symbol: "A#x", shape: " " }] }],
    [
      "one symbol declared twice",
      {
        interfaces: [
          { symbol: "A#x", shape: "string" },
          { symbol: "A#x", shape: "number" },
        ],
      },
    ],
    [
      "a contract both changed and consumed",
      { contractIds: ["ctr.a"], consumesContractIds: ["ctr.a"] },
    ],
    [
      "more than 64 claim entries",
      { plannedPaths: Array.from({ length: 65 }, (_, i) => `f${String(i)}.ts`) },
    ],
  ])("refuses %s", (_label, over) => {
    expect(() => scope(over as never)).toThrow(ScopeInputError);
  });
});
