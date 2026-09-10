import { describe, expect, it } from "vitest";
import { decideCanStart, type CanStartInputs } from "@cocurrent/contracts";
import type { PilotDeclaredScope, PilotScopeConflict } from "@cocurrent/contracts";
import {
  compareAgainstActive,
  compareScope,
  decideCoordinatedStart,
  parseDeclaredScope,
  pathsOverlap,
  scopesOverlap,
  type ActiveClaim,
} from "../src/pilot/intents.js";
import { PilotError } from "../src/pilot/errors.js";

/**
 * The declared-intent comparison rules, offline. No database and no server.
 *
 * The last block is a PARITY check against `decideCanStart` in
 * `@cocurrent/contracts`, which is the authority for the scope half of the
 * rule. The pilot cannot call it — it has no approved spec revision and no
 * domain bundle — so this pins the mirror to the original instead of trusting
 * that two copies stay in step.
 */

const emptyScope: PilotDeclaredScope = {
  paths: [],
  components: [],
  contracts: [],
  symbols: {},
};

const claim = (
  scope: Partial<PilotDeclaredScope>,
  over: Partial<ActiveClaim> = {},
): ActiveClaim => ({
  intentId: "intent-a",
  sessionKey: "session-a",
  memberId: "member-a",
  username: "ana",
  taskRole: "backend",
  summary: "change the create-user response",
  phase: "implementing",
  scope: { ...emptyScope, ...scope },
  leaseState: "active",
  ...over,
});

describe("path overlap", () => {
  it("matches a file against a directory that contains it", () => {
    expect(pathsOverlap("apps/server", "apps/server/src/pilot/context.ts")).toBe(true);
    expect(pathsOverlap("./apps/server/", "apps/server")).toBe(true);
  });

  it("does not match a sibling whose name merely starts the same", () => {
    expect(pathsOverlap("apps/server", "apps/server-readiness/INTEGRATION.md")).toBe(false);
  });

  it("does not match unrelated paths", () => {
    expect(pathsOverlap("apps/web/index.html", "packages/contracts/src/pilot.ts")).toBe(false);
  });
});

describe("two sessions declaring the same file", () => {
  const conflicts = compareScope(
    { ...emptyScope, paths: ["apps/server/src/pilot/context.ts"] },
    claim({ paths: ["apps/server/src/pilot/context.ts"] }),
  );

  it("warns, and names both the other task and the overlapping scope", () => {
    expect(conflicts).toHaveLength(1);
    const only = conflicts[0] as PilotScopeConflict;
    expect(only.kind).toBe("same_path");
    expect(only.value).toBe("apps/server/src/pilot/context.ts");
    expect(only.withSummary).toBe("change the create-user response");
    expect(only.withSessionKey).toBe("session-a");
  });

  it("is a warning, not a proven Git conflict", () => {
    expect(conflicts[0]?.severity).toBe("warning");
    expect(decideCoordinatedStart(true, conflicts).coordinatedStart).toBe(true);
  });
});

describe("shared symbols carry their scope", () => {
  it("blocks when one field is declared with two different shapes", () => {
    const conflicts = compareScope(
      { ...emptyScope, symbols: { "CreateUserResponse#userId": "userId: string" } },
      claim({ symbols: { "CreateUserResponse#userId": "id: string" } }),
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.severity).toBe("blocking");
    expect(conflicts[0]?.kind).toBe("incompatible_interface");
    expect(conflicts[0]?.detail).toContain("userId: string");
    expect(conflicts[0]?.detail).toContain("id: string");
    expect(decideCoordinatedStart(true, conflicts).coordinatedStart).toBe(false);
  });

  it("warns, without blocking, when both declare the same shape", () => {
    const conflicts = compareScope(
      { ...emptyScope, symbols: { "CreateUserResponse#userId": "userId: string" } },
      claim({ symbols: { "CreateUserResponse#userId": "userId: string" } }),
    );
    expect(conflicts[0]?.severity).toBe("warning");
    expect(conflicts[0]?.kind).toBe("shared_symbol");
  });

  it("does not conflict on the same NAME in a different scope", () => {
    const conflicts = compareScope(
      { ...emptyScope, symbols: { "apps/web/src/list.ts#userId": "const userId" } },
      claim({ symbols: { "CreateUserResponse#userId": "userId: string" } }),
    );
    expect(conflicts).toEqual([]);
  });
});

describe("an expired lease is labelled, never assumed stopped", () => {
  const conflicts = compareScope(
    { ...emptyScope, paths: ["apps/server/src/pilot/context.ts"] },
    claim({ paths: ["apps/server/src/pilot/context.ts"] }, { leaseState: "stale" }),
  );

  it("still reports the overlap and says the claim is stale", () => {
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.withLeaseState).toBe("stale");
  });
});

describe("ordering and eligibility", () => {
  it("puts blocking conflicts first so the actionable one is not buried", () => {
    const conflicts = compareAgainstActive(
      {
        ...emptyScope,
        paths: ["apps/server"],
        symbols: { "CreateUserResponse#userId": "userId: string" },
      },
      [
        claim({ paths: ["apps/server/src/pilot/context.ts"] }, { intentId: "i1" }),
        claim({ symbols: { "CreateUserResponse#userId": "id: string" } }, { intentId: "i2" }),
      ],
    );
    expect(conflicts.map((c) => c.severity)).toEqual(["blocking", "warning"]);
  });

  it("reports no_lease separately from a conflict", () => {
    expect(decideCoordinatedStart(false, []).scopeEligibility).toBe("no_lease");
    expect(decideCoordinatedStart(false, []).coordinatedStart).toBe(false);
    expect(decideCoordinatedStart(true, []).scopeEligibility).toBe("granted");
  });

  it("answers whether two scopes touch at all", () => {
    expect(
      scopesOverlap({ ...emptyScope, paths: ["apps"] }, { ...emptyScope, paths: ["apps/web"] }),
    ).toBe(true);
    expect(
      scopesOverlap({ ...emptyScope, paths: ["apps"] }, { ...emptyScope, paths: ["packages"] }),
    ).toBe(false);
  });
});

describe("declared scope validation", () => {
  it("refuses a bare symbol name, which would reserve every local of that name", () => {
    expect(() => parseDeclaredScope({ symbols: { userId: "string" } })).toThrow(PilotError);
    try {
      parseDeclaredScope({ symbols: { userId: "string" } });
    } catch (cause) {
      expect((cause as PilotError).message).toContain("scope");
    }
  });

  it("refuses an absolute path and a traversal", () => {
    expect(() => parseDeclaredScope({ paths: ["/etc/passwd"] })).toThrow(PilotError);
    expect(() => parseDeclaredScope({ paths: ["apps/../../secrets"] })).toThrow(PilotError);
  });

  it("refuses an unknown property rather than ignoring it", () => {
    expect(() => parseDeclaredScope({ files: ["a.ts"] })).toThrow(PilotError);
  });

  it("canonicalises to sorted unique sets, so one declaration hashes one way", () => {
    const scope = parseDeclaredScope({
      paths: ["./b.ts", "a.ts", "b.ts/"],
      components: ["z", "a", "z"],
    });
    expect(scope.paths).toEqual(["a.ts", "b.ts"]);
    expect(scope.components).toEqual(["a", "z"]);
  });
});

/* ------------------------------------------------------------------ parity */

const canStartBase: CanStartInputs = {
  bundle: {
    revision: 4,
    renderingVersion: "ctx-render-0.1.0",
    mandatoryIds: ["TASK-1"],
    includedIds: ["TASK-1"],
    deferredIds: [],
    prerequisiteTaskIds: [],
    contractBoundaries: [],
    renderedContext: "# TASK-1",
    renderedBytes: 8,
    budgetBytes: 24_576,
    bundleHash: "c".repeat(64),
    blocked: false,
    blockedReasons: [],
  },
  approved: { projectId: "proj.pilot", specRevision: 4, graphHash: "a".repeat(64) },
  expectedSpecRevision: 4,
  expectedIntentRevision: 2,
  currentIntentRevision: 2,
  satisfiedPrerequisiteTaskIds: [],
  ambiguousTaskIds: [],
  scopeEligibility: "granted",
  scopeConflicts: [],
  verificationSetupComplete: true,
};

describe("parity with decideCanStart on the scope inputs", () => {
  const blocking: PilotScopeConflict[] = [
    {
      severity: "blocking",
      kind: "incompatible_interface",
      value: "CreateUserResponse#userId",
      withIntentId: "i1",
      withSessionKey: "s1",
      withUsername: "ana",
      withTaskRole: "backend",
      withSummary: "change the response",
      withPhase: "implementing",
      withLeaseState: "active",
      detail: "two shapes",
    },
  ];
  const warning: PilotScopeConflict[] = [
    { ...blocking[0]!, severity: "warning", kind: "same_path" },
  ];

  const cases: readonly { hasLease: boolean; conflicts: PilotScopeConflict[] }[] = [
    { hasLease: true, conflicts: [] },
    { hasLease: true, conflicts: warning },
    { hasLease: true, conflicts: blocking },
    { hasLease: false, conflicts: [] },
    { hasLease: false, conflicts: blocking },
  ];

  it("agrees with the authority on every scope combination", () => {
    for (const { hasLease, conflicts } of cases) {
      const mine = decideCoordinatedStart(hasLease, conflicts);
      const theirs = decideCanStart({
        ...canStartBase,
        scopeEligibility: mine.scopeEligibility,
        scopeConflicts: conflicts,
      });
      expect([mine.scopeEligibility, mine.coordinatedStart, mine.reasons]).toEqual([
        mine.scopeEligibility,
        theirs.canStart,
        theirs.reasons,
      ]);
    }
  });
});
