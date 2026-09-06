import { describe, expect, it } from "vitest";
import {
  approvedRefProblems,
  decideCanStart,
  isApprovedSpecRef,
  toWireContextBundle,
} from "../src/boundaries.js";
import type {
  ApprovedSpecRef,
  CanStartInputs,
  DomainContextBundle,
  ServerResolvedSession,
} from "../src/boundaries.js";
import { validateContextBundle } from "../src/validate.js";

const approved: ApprovedSpecRef = {
  projectId: "proj.pilot",
  specRevision: 4,
  graphHash: "a".repeat(64),
};

const bundle: DomainContextBundle = {
  revision: 4,
  renderingVersion: "ctx-render-0.1.0",
  mandatoryIds: ["TASK-1", "REQ-1"],
  includedIds: ["TASK-1", "REQ-1", "API-1"],
  deferredIds: [],
  // Domain results kept from Aayush's accepted CTX bundle (6c4e17d).
  prerequisiteTaskIds: [],
  contractBoundaries: [
    {
      contractId: "API-1",
      providerComponentIds: ["CMP-api"],
      providerTaskIds: ["TASK-2"],
      consumerComponentIds: ["CMP-ui"],
      consumerTaskIds: ["TASK-1"],
    },
  ],
  renderedContext: "# TASK-1\nAcceptance: invoice total matches the approved API.",
  renderedBytes: 58,
  budgetBytes: 24576,
  bundleHash: "c".repeat(64),
  blocked: false,
  blockedReasons: [],
};

const session: ServerResolvedSession = {
  projectId: "proj.pilot",
  sessionId: "session.api",
  intentRevision: 2,
  eventCursor: 12,
};

const canStartInputs: CanStartInputs = {
  bundle,
  approved,
  expectedSpecRevision: 4,
  expectedIntentRevision: 2,
  currentIntentRevision: 2,
  satisfiedPrerequisiteTaskIds: [],
  ambiguousTaskIds: [],
  scopeEligibility: "granted",
  scopeConflicts: [],
  verificationSetupComplete: true,
};

/** Unwrap a projection that is expected to succeed. */
function wireOf(p: ReturnType<typeof toWireContextBundle>): Record<string, unknown> {
  if (!p.ok) throw new Error(`unexpected refusal: ${p.problems.map((x) => x.code).join(",")}`);
  return p.bundle;
}

describe("an approved revision is not a proposal baseRevision", () => {
  it("accepts a server-assigned approved reference", () => {
    expect(approvedRefProblems(approved)).toEqual([]);
    expect(isApprovedSpecRef(approved)).toBe(true);
  });

  it("refuses a proposal carrying baseRevision as if it were approved", () => {
    // A proposal with baseRevision 3 describes a change TO revision 3. It is
    // neither revision 3 nor revision 4, and unapproved content must never
    // reach a context bundle (R11).
    const proposal = {
      projectId: "proj.pilot",
      proposalId: "prop.1",
      proposalHash: "b".repeat(64),
      baseRevision: 3,
    };
    const problems = approvedRefProblems(proposal);
    expect(problems.map((p) => p.code)).toContain("PROPOSAL_USED_AS_APPROVED");
    expect(isApprovedSpecRef(proposal)).toBe(false);
  });

  it("refuses a proposal even when it also carries a plausible specRevision", () => {
    const disguised = { ...approved, baseRevision: 3 };
    expect(approvedRefProblems(disguised).map((p) => p.code)).toContain(
      "PROPOSAL_USED_AS_APPROVED",
    );
  });

  it("rejects malformed approved references", () => {
    expect(approvedRefProblems(null).map((p) => p.code)).toEqual(["NOT_AN_OBJECT"]);
    expect(approvedRefProblems({ ...approved, specRevision: -1 }).map((p) => p.code)).toContain(
      "MISSING_SPEC_REVISION",
    );
    expect(approvedRefProblems({ ...approved, specRevision: 1.5 }).map((p) => p.code)).toContain(
      "MISSING_SPEC_REVISION",
    );
    expect(
      approvedRefProblems({ ...approved, graphHash: "A".repeat(64) }).map((p) => p.code),
    ).toContain("BAD_GRAPH_HASH");
    expect(approvedRefProblems({ ...approved, projectId: "" }).map((p) => p.code)).toContain(
      "MISSING_PROJECT",
    );
  });
});

describe("wire projection refuses rather than relabels", () => {
  it("produces an envelope that satisfies the approved wire schema", () => {
    const wire = wireOf(toWireContextBundle(bundle, approved, session));
    expect(validateContextBundle(wire), JSON.stringify(wire)).toEqual({ ok: true });
  });

  it("REFUSES a bundle built from an older revision instead of restamping it", () => {
    // Emitting specRevision 4 over revision-2 text and hash would produce a
    // current-looking object carrying stale content.
    const stale = { ...bundle, revision: 2, renderedContext: "text from revision 2" };
    const projection = toWireContextBundle(stale, approved, session);
    expect(projection.ok).toBe(false);
    if (!projection.ok) {
      expect(projection.problems.map((p) => p.code)).toContain("BUNDLE_REVISION_MISMATCH");
    }
  });

  it("REFUSES a session in a different project from the approved specification", () => {
    const projection = toWireContextBundle(bundle, approved, {
      ...session,
      projectId: "proj.other",
    });
    expect(projection.ok).toBe(false);
    if (!projection.ok)
      expect(projection.problems.map((p) => p.code)).toContain("PROJECT_MISMATCH");
  });

  it("takes session identity and cursor from the server, never from the graph", () => {
    const wire = wireOf(toWireContextBundle(bundle, approved, session));
    expect(wire.projectId).toBe("proj.pilot");
    expect(wire.sessionId).toBe("session.api");
    expect(wire.intentRevision).toBe(2);
    expect(wire.eventCursor).toBe(12);
    expect(Object.keys(bundle)).not.toContain("sessionId");
    expect(Object.keys(bundle)).not.toContain("eventCursor");
  });

  it("emits the approved specRevision only when the bundle already agrees", () => {
    const wire = wireOf(toWireContextBundle(bundle, approved, session));
    expect(wire.specRevision).toBe(4);
    expect(bundle.revision).toBe(4);
  });

  it("enforces mandatory/included/deferred invariants at this boundary", () => {
    const orphanMandatory = { ...bundle, mandatoryIds: ["TASK-1", "MISSING"] };
    expect(toWireContextBundle(orphanMandatory, approved, session).ok).toBe(false);

    const overlapping = { ...bundle, deferredIds: ["TASK-1"] };
    const projection = toWireContextBundle(overlapping, approved, session);
    expect(projection.ok).toBe(false);
    if (!projection.ok) {
      expect(projection.problems.map((p) => p.code)).toContain("DEFERRED_OVERLAPS_INCLUDED");
    }
  });

  it("rejects a blocked/reasons contradiction in either direction", () => {
    const unblockedWithReasons = {
      ...bundle,
      blockedReasons: [{ code: "X", message: "m", ids: [] }],
    };
    expect(toWireContextBundle(unblockedWithReasons, approved, session).ok).toBe(false);

    const blockedNoReason = { ...bundle, blocked: true, blockedReasons: [] };
    expect(toWireContextBundle(blockedNoReason, approved, session).ok).toBe(false);
  });

  it("renders structured blocked reasons, keeping their record IDs", () => {
    const blocked: DomainContextBundle = {
      ...bundle,
      blocked: true,
      blockedReasons: [
        { code: "CONTEXT_TOO_LARGE", message: "mandatory content exceeds budget", ids: ["REQ-1"] },
      ],
    };
    const wire = wireOf(toWireContextBundle(blocked, approved, session)) as { reasons: string[] };
    expect(wire.reasons).toEqual(["CONTEXT_TOO_LARGE: mandatory content exceeds budget (REQ-1)"]);
    expect(validateContextBundle(wire)).toEqual({ ok: true });
  });

  it("retains domain results the wire object has no field for", () => {
    // Prerequisites and contract boundaries are genuine traversal results the
    // server needs; dropping them because the wire omits them would lose the
    // facts canStart depends on.
    expect(bundle.prerequisiteTaskIds).toBeDefined();
    expect(bundle.contractBoundaries[0]?.contractId).toBe("API-1");
    expect(bundle.renderedBytes).toBeGreaterThan(0);
    expect(bundle.budgetBytes).toBeGreaterThan(0);
  });
});

describe("blocked:false is not canStart", () => {
  it("starts when every server condition also holds", () => {
    const decision = decideCanStart(canStartInputs);
    expect(decision.canStart).toBe(true);
    expect(decision.reasons).toEqual([]);
    expect(decision.verificationState).toBe("ready");
  });

  it("refuses a stale caller even though the bundle built fine", () => {
    // The traversal succeeded; the caller resolved against an older revision.
    const decision = decideCanStart({ ...canStartInputs, expectedSpecRevision: 3 });
    expect(canStartInputs.bundle.blocked).toBe(false);
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("STALE_CONTEXT");
  });

  it("refuses a bundle built from a different revision than the approved one", () => {
    const decision = decideCanStart({ ...canStartInputs, bundle: { ...bundle, revision: 3 } });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("BUNDLE_REVISION_MISMATCH");
  });

  it("refuses a superseded intent revision", () => {
    const decision = decideCanStart({ ...canStartInputs, currentIntentRevision: 3 });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("REVISION_CONFLICT");
  });

  it("refuses an unresolved blocking scope conflict", () => {
    const decision = decideCanStart({
      ...canStartInputs,
      scopeConflicts: [{ severity: "blocking" }],
    });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("SCOPE_CONFLICT");
  });

  it("does not treat an advisory warning as blocking", () => {
    const decision = decideCanStart({
      ...canStartInputs,
      scopeConflicts: [{ severity: "warning" }, { severity: "info" }],
    });
    expect(decision.canStart).toBe(true);
  });

  it("refuses an unblocked bundle that resolved no mandatory records", () => {
    const empty = { ...bundle, mandatoryIds: [], includedIds: [] };
    const decision = decideCanStart({ ...canStartInputs, bundle: empty });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("NO_MANDATORY_CONTEXT");
  });

  it("propagates an explicitly blocked bundle with its codes", () => {
    const blocked: DomainContextBundle = {
      ...bundle,
      blocked: true,
      blockedReasons: [{ code: "UNKNOWN_TASK_ID", message: "no such task" }],
    };
    const decision = decideCanStart({ ...canStartInputs, bundle: blocked });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.find((r) => r.code === "CONTEXT_BLOCKED")?.detail).toContain(
      "UNKNOWN_TASK_ID",
    );
  });

  it("reports every failing condition, not only the first", () => {
    const decision = decideCanStart({
      ...canStartInputs,
      expectedSpecRevision: 3,
      currentIntentRevision: 9,
      scopeConflicts: [{ severity: "blocking" }],
    });
    expect(decision.reasons.map((r) => r.code).toSorted()).toEqual([
      "REVISION_CONFLICT",
      "SCOPE_CONFLICT",
      "STALE_CONTEXT",
    ]);
  });

  it("refuses while a prerequisite task is incomplete", () => {
    const withPrereq = { ...bundle, prerequisiteTaskIds: ["TASK-0"] };
    const decision = decideCanStart({ ...canStartInputs, bundle: withPrereq });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("PREREQUISITES_INCOMPLETE");

    const satisfied = decideCanStart({
      ...canStartInputs,
      bundle: withPrereq,
      satisfiedPrerequisiteTaskIds: ["TASK-0"],
    });
    expect(satisfied.canStart).toBe(true);
  });

  it("refuses an ambiguous intent rather than auto-resolving it", () => {
    const decision = decideCanStart({ ...canStartInputs, ambiguousTaskIds: ["TASK-1", "TASK-9"] });
    expect(decision.canStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("AMBIGUOUS_INTENT");
  });

  it("distinguishes an ungranted scope lease from a scope conflict", () => {
    const noLease = decideCanStart({ ...canStartInputs, scopeEligibility: "no_lease" });
    expect(noLease.canStart).toBe(false);
    expect(noLease.reasons.map((r) => r.code)).toContain("SCOPE_NOT_LEASED");

    const conflict = decideCanStart({ ...canStartInputs, scopeEligibility: "conflict" });
    expect(conflict.reasons.map((r) => r.code)).toContain("SCOPE_CONFLICT");
  });

  it("reports setup_required without preventing a start (R13)", () => {
    // A new project may load context before any check profile exists.
    const decision = decideCanStart({ ...canStartInputs, verificationSetupComplete: false });
    expect(decision.canStart).toBe(true);
    expect(decision.verificationState).toBe("setup_required");
  });
});
