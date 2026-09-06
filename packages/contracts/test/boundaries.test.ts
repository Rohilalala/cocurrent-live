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
  renderedContext: "# TASK-1\nAcceptance: invoice total matches the approved API.",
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
  scopeConflicts: [],
  verificationSetupComplete: true,
};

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

describe("domain bundle to wire bundle", () => {
  it("produces an envelope that satisfies the approved wire schema", () => {
    const wire = toWireContextBundle(bundle, approved, session);
    expect(validateContextBundle(wire), JSON.stringify(wire)).toEqual({ ok: true });
  });

  it("takes session identity and cursor from the server, never from the graph", () => {
    const wire = toWireContextBundle(bundle, approved, session) as Record<string, unknown>;
    expect(wire.projectId).toBe("proj.pilot");
    expect(wire.sessionId).toBe("session.api");
    expect(wire.intentRevision).toBe(2);
    expect(wire.eventCursor).toBe(12);
    // The domain bundle carries none of these, by design.
    expect(Object.keys(bundle)).not.toContain("sessionId");
    expect(Object.keys(bundle)).not.toContain("eventCursor");
  });

  it("takes specRevision from the approved reference, not the bundle", () => {
    const wire = toWireContextBundle({ ...bundle, revision: 99 }, approved, session);
    expect((wire as { specRevision: number }).specRevision).toBe(4);
  });

  it("renders structured blocked reasons as bounded strings", () => {
    const blocked: DomainContextBundle = {
      ...bundle,
      blocked: true,
      blockedReasons: [{ code: "CONTEXT_TOO_LARGE", message: "mandatory content exceeds budget" }],
    };
    const wire = toWireContextBundle(blocked, approved, session) as { reasons: string[] };
    expect(wire.reasons).toEqual(["CONTEXT_TOO_LARGE: mandatory content exceeds budget"]);
    expect(validateContextBundle(wire)).toEqual({ ok: true });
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

  it("reports setup_required without preventing a start (R13)", () => {
    // A new project may load context before any check profile exists.
    const decision = decideCanStart({ ...canStartInputs, verificationSetupComplete: false });
    expect(decision.canStart).toBe(true);
    expect(decision.verificationState).toBe("setup_required");
  });
});
