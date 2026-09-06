import { describe, expect, it } from "vitest";
import {
  AUTHORITATIVE_STATES,
  COVERAGE_LIMITED_STATES,
  MAX_TERMINATION_DETAIL_BYTES,
  NON_AUTHORITATIVE_STATES,
  PRE_EXECUTION_STATES,
  TERMINATION_KINDS,
  acceptanceCoverage,
  approvedAcceptanceIds,
  approvedMappingFromProfile,
  approvedProfileProblems,
  checkOutcomeProblems,
  compareSourcePosition,
  coverageAuthority,
  evidenceAuthority,
  decideFailureClearing,
  executionEvidenceProblems,
} from "../src/evidence.js";
import type {
  AttemptOrdering,
  CandidateStatus,
  CheckOutcome,
  ExecutionEvidence,
  ExistingFailure,
  ResolvedFailureSelection,
  SourcePosition,
} from "../src/evidence.js";
import { GOLDEN_CHECK_PROFILE, GOLDEN_RUNNER_JOB } from "../src/fixtures.js";
import { candidateDigest, candidateSnapshotHashes } from "../src/runnerjob.js";

const job = GOLDEN_RUNNER_JOB;
/** The AUTHORITY is the approved profile itself, not a derived mapping object. */
const profile = GOLDEN_CHECK_PROFILE;
/** Derived view, used only to build fixtures and to prove it is NOT authority. */
const mapping = approvedMappingFromProfile(profile);

const approvedIdsFor = (checkId: string): string[] => [
  ...(profile.commands.find((c) => c.checkId === checkId)?.acceptanceIds ?? []),
];

const passedCheck = (checkId: string, acceptanceIds = approvedIdsFor(checkId)): CheckOutcome => ({
  checkId,
  acceptanceIds,
  exitCode: 0,
  result: "passed",
  evidenceRef: `log/${checkId}`,
});

const base: ExecutionEvidence = {
  candidateDigest: candidateDigest(job),
  attemptId: "attempt.1",
  epochId: job.epochId,
  specRevision: job.specRevision,
  snapshotHashes: candidateSnapshotHashes(job),
  checkProfileDigest: job.checkProfileDigest,
  executedImageDigest: job.runnerImageDigest,
  status: "passed",
  checks: [passedCheck("check.typecheck"), passedCheck("check.contracts")],
  excludedSessions: [],
};

describe("a per-check label is not a result", () => {
  it("accepts a consistent passed check", () => {
    expect(checkOutcomeProblems(passedCheck("check.typecheck"))).toEqual([]);
  });

  it("rejects passed with a nonzero or null exit", () => {
    // This is the exact shape of a manufactured pass.
    for (const exitCode of [1, 137, null]) {
      const problems = checkOutcomeProblems({ ...passedCheck("c"), exitCode });
      expect(
        problems.map((p) => p.code),
        String(exitCode),
      ).toContain("PASSED_WITHOUT_ZERO_EXIT");
    }
  });

  it("rejects failed with a zero exit", () => {
    expect(
      checkOutcomeProblems({ ...passedCheck("c"), result: "failed", exitCode: 0 }).map(
        (p) => p.code,
      ),
    ).toContain("FAILED_WITH_ZERO_EXIT");
  });

  it("allows failed with a null exit only when termination is recorded", () => {
    // Execution started and was interrupted, killed or timed out before an exit
    // status existed. Without that record it is indistinguishable from a check
    // that never started, which is not_run.
    expect(
      checkOutcomeProblems({
        ...passedCheck("c"),
        result: "failed",
        exitCode: null,
        termination: { kind: "killed", detail: "runner cancelled the container" },
      }),
    ).toEqual([]);
    expect(
      checkOutcomeProblems({ ...passedCheck("c"), result: "failed", exitCode: null }).map(
        (p) => p.code,
      ),
    ).toContain("FAILED_NULL_WITHOUT_TERMINATION");
  });

  it("rejects not_run that reports an exit code", () => {
    const problems = checkOutcomeProblems({
      ...passedCheck("c"),
      result: "not_run",
      exitCode: 0,
    });
    expect(problems.map((p) => p.code)).toContain("NOT_RUN_WITH_EXIT");
  });

  it("accepts not_run with a null exit and requires no evidence reference", () => {
    expect(
      checkOutcomeProblems({
        checkId: "c",
        acceptanceIds: [],
        exitCode: null,
        result: "not_run",
        evidenceRef: "",
      }),
    ).toEqual([]);
  });

  it("requires an evidence reference for a check that actually ran", () => {
    expect(
      checkOutcomeProblems({ ...passedCheck("c"), evidenceRef: "" }).map((p) => p.code),
    ).toContain("MISSING_EVIDENCE_REF");
  });
});

describe("attempt-level consistency against the job", () => {
  it("accepts consistent evidence for the golden job", () => {
    expect(executionEvidenceProblems(base, job, profile)).toEqual([]);
  });

  it("rejects evidence describing a different candidate", () => {
    expect(
      executionEvidenceProblems({ ...base, candidateDigest: "9".repeat(64) }, job, profile).map(
        (p) => p.code,
      ),
    ).toContain("CANDIDATE_MISMATCH");
  });

  it("rejects evidence produced under a different profile or image", () => {
    expect(
      executionEvidenceProblems({ ...base, checkProfileDigest: "9".repeat(64) }, job, profile).map(
        (p) => p.code,
      ),
    ).toContain("PROFILE_DIGEST_MISMATCH");
    expect(
      executionEvidenceProblems(
        { ...base, executedImageDigest: `sha256:${"9".repeat(64)}` },
        job,
        profile,
      ).map((p) => p.code),
    ).toContain("IMAGE_MISMATCH");
  });

  it("rejects a snapshot set that is not the candidate's session-ordered selection", () => {
    const swapped = [...base.snapshotHashes].toReversed();
    expect(
      executionEvidenceProblems({ ...base, snapshotHashes: swapped }, job, profile).map(
        (p) => p.code,
      ),
    ).toContain("SNAPSHOT_SET_MISMATCH");
  });

  it("refuses to let attempt identity collapse into candidate identity", () => {
    // A retry is a new attempt of the same candidate, not a second verification.
    expect(
      executionEvidenceProblems({ ...base, attemptId: base.candidateDigest }, job, profile).map(
        (p) => p.code,
      ),
    ).toContain("ATTEMPT_IDENTITY_COLLAPSED");
  });

  it("rejects a check that the approved profile does not contain", () => {
    const evidence = { ...base, checks: [...base.checks, passedCheck("check.smuggled")] };
    expect(executionEvidenceProblems(evidence, job, profile).map((p) => p.code)).toContain(
      "UNAPPROVED_CHECK",
    );
  });

  it("rejects the same check reported twice", () => {
    const evidence = { ...base, checks: [...base.checks, passedCheck("check.typecheck")] };
    expect(executionEvidenceProblems(evidence, job, profile).map((p) => p.code)).toContain(
      "DUPLICATE_CHECK",
    );
  });

  it("rejects a session that is both selected and excluded", () => {
    expect(
      executionEvidenceProblems({ ...base, excludedSessions: ["session.api"] }, job, profile).map(
        (p) => p.code,
      ),
    ).toContain("EXCLUDED_SESSION_INCLUDED");
  });
});

describe("candidate state legality", () => {
  it("refuses a completed check in a pre-execution state", () => {
    const queued: ExecutionEvidence = { ...base, status: "queued" };
    expect(executionEvidenceProblems(queued, job, profile).map((p) => p.code)).toContain(
      "COMPLETED_CHECK_BEFORE_EXECUTION",
    );
  });

  it("lets a checking candidate retain observations while earning no coverage", () => {
    // Mid-run observations are real; they are simply not authoritative yet.
    const checking: ExecutionEvidence = { ...base, status: "checking" };
    expect(executionEvidenceProblems(checking, job, profile)).toEqual([]);
    const coverage = acceptanceCoverage(checking, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("none");
      expect(coverage.covered).toEqual([]);
    }
  });

  it("refuses passed unless every approved check passed", () => {
    const partial: ExecutionEvidence = {
      ...base,
      checks: [passedCheck("check.typecheck")],
    };
    const problems = executionEvidenceProblems(partial, job, profile);
    expect(problems.map((p) => p.code)).toContain("PASSED_WITHOUT_FULL_COVERAGE");
    expect(problems.find((p) => p.code === "PASSED_WITHOUT_FULL_COVERAGE")?.detail).toContain(
      "check.contracts",
    );
  });

  it("allows a failed candidate to contain a legitimate passed check", () => {
    // A real failure usually coexists with checks that genuinely passed.
    const mixed: ExecutionEvidence = {
      ...base,
      status: "failed",
      checks: [
        passedCheck("check.typecheck"),
        {
          checkId: "check.contracts",
          acceptanceIds: approvedIdsFor("check.contracts"),
          exitCode: 1,
          result: "failed",
          evidenceRef: "log/contracts",
        },
      ],
    };
    expect(executionEvidenceProblems(mixed, job, profile)).toEqual([]);
  });

  it("refuses failed when nothing actually failed", () => {
    expect(
      executionEvidenceProblems({ ...base, status: "failed" }, job, profile).map((p) => p.code),
    ).toContain("FAILED_WITHOUT_A_FAILURE");
  });

  it("refuses completed outcomes in conflict or setup_required, which are pre-execution", () => {
    for (const status of ["conflict", "setup_required"] as const) {
      expect(
        executionEvidenceProblems({ ...base, status }, job, profile).map((p) => p.code),
        status,
      ).toContain("COMPLETED_CHECK_BEFORE_EXECUTION");
    }
    // cancelled and incomplete are NOT pre-execution: they may retain real
    // observations, and are gated by authority rather than by consistency.
    for (const status of ["cancelled", "incomplete"] as const) {
      expect(executionEvidenceProblems({ ...base, status }, job, profile), status).toEqual([]);
    }
  });
});

describe("coverage comes from the approved profile, not the report", () => {
  it("counts only approved criteria of checks that genuinely passed", () => {
    const evidence: ExecutionEvidence = {
      ...base,
      status: "failed",
      checks: [
        passedCheck("check.typecheck"),
        {
          checkId: "check.contracts",
          acceptanceIds: approvedIdsFor("check.contracts"),
          exitCode: 1,
          result: "failed",
          evidenceRef: "log/contracts",
        },
      ],
    };
    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      // The failed check's criteria stay uncovered; the passed one's do not.
      expect(coverage.covered).toEqual(["acc.compiles"]);
      expect(coverage.uncovered).toEqual(["acc.alpha", "acc.zeta"]);
    }
  });

  it("F5: an invented acceptance ID earns no coverage and is rejected", () => {
    // An approved check ID is not authority for an acceptance ID its report
    // happens to echo.
    const invented: ExecutionEvidence = {
      ...base,
      checks: [
        { ...passedCheck("check.typecheck"), acceptanceIds: ["acc.never-approved"] },
        passedCheck("check.contracts"),
      ],
    };
    expect(executionEvidenceProblems(invented, job, profile).map((p) => p.code)).toContain(
      "ACCEPTANCE_MAPPING_MISMATCH",
    );
    const coverage = acceptanceCoverage(invented, job, profile);
    expect(coverage.ok).toBe(false);
  });

  it("F5: a real acceptance ID assigned to the wrong check is rejected", () => {
    // acc.alpha is real, but the profile maps it to check.contracts.
    const misassigned: ExecutionEvidence = {
      ...base,
      checks: [
        { ...passedCheck("check.typecheck"), acceptanceIds: ["acc.alpha"] },
        passedCheck("check.contracts"),
      ],
    };
    expect(executionEvidenceProblems(misassigned, job, profile).map((p) => p.code)).toContain(
      "ACCEPTANCE_MAPPING_MISMATCH",
    );
  });

  it("F5: coverage refuses evidence whose passed check has a nonzero exit", () => {
    const contradictory: ExecutionEvidence = {
      ...base,
      checks: [{ ...passedCheck("check.typecheck"), exitCode: 1 }, passedCheck("check.contracts")],
    };
    const coverage = acceptanceCoverage(contradictory, job, profile);
    expect(coverage.ok).toBe(false);
    if (!coverage.ok) {
      expect(coverage.problems.map((p) => p.code)).toContain("PASSED_WITHOUT_ZERO_EXIT");
    }
  });

  it("F5: a different approved profile does not hash to this job's digest", () => {
    const other = { ...profile, fixtureDigest: "9".repeat(64) };
    expect(executionEvidenceProblems(base, job, other).map((p) => p.code)).toContain(
      "PROFILE_NOT_FOR_THIS_JOB",
    );
  });

  it("F5: an altered mapping under the original digest is REFUSED at the boundary", () => {
    // The earlier API took an ApprovedCheckMapping and checked only its digest
    // STRING. The caller supplied both, so cloning a genuine mapping, rewriting
    // its acceptanceIds and leaving the digest untouched produced coverage for
    // an invented criterion. A derivation helper is not enforcement.
    const forgedMapping = structuredClone(mapping) as unknown;
    (forgedMapping as { checks: { acceptanceIds: string[] }[] }).checks[0]!.acceptanceIds = [
      "acc.never-approved",
    ];
    const forgedEcho: ExecutionEvidence = {
      ...base,
      checks: [
        { ...passedCheck("check.typecheck"), acceptanceIds: ["acc.never-approved"] },
        passedCheck("check.contracts"),
      ],
    };
    // A raw mapping is no longer accepted as authority at all.
    expect(
      executionEvidenceProblems(forgedEcho, job, forgedMapping as never).map((p) => p.code),
    ).toEqual(["NOT_AN_APPROVED_PROFILE"]);
    expect(acceptanceCoverage(forgedEcho, job, forgedMapping as never).ok).toBe(false);
  });

  it("F5: altering approved profile CONTENT cannot retain the old job digest", () => {
    // The digest is recomputed from the profile, so an edit changes it.
    const altered = {
      ...profile,
      commands: [
        { ...profile.commands[0]!, acceptanceIds: ["acc.never-approved"] },
        profile.commands[1]!,
      ],
    };
    expect(executionEvidenceProblems(base, job, altered).map((p) => p.code)).toContain(
      "PROFILE_NOT_FOR_THIS_JOB",
    );
  });

  it("F5: rejects malformed profile input at runtime, across serialization", () => {
    for (const bad of [null, 42, "profile", [], {}, { commands: "no" }]) {
      expect(
        approvedProfileProblems(bad).map((p) => p.code),
        JSON.stringify(bad),
      ).toContain("NOT_AN_APPROVED_PROFILE");
    }
    expect(approvedProfileProblems(profile)).toEqual([]);
    // A round trip through JSON is still accepted.
    expect(approvedProfileProblems(JSON.parse(JSON.stringify(profile)) as unknown)).toEqual([]);
  });

  it("F5: coverage is profile-scoped unless an authoritative universe is supplied", () => {
    // An empty `uncovered` must not be read as "the project has no gaps": the
    // approved graph can require criteria this profile never maps (R18).
    const scoped = acceptanceCoverage(base, job, profile);
    expect(scoped.ok).toBe(true);
    if (scoped.ok) {
      expect(scoped.scope).toBe("profile");
      expect(scoped.uncovered).toEqual([]);
      expect(scoped.unmapped).toEqual([]);
    }

    const project = acceptanceCoverage(base, job, profile, [
      "acc.alpha",
      "acc.compiles",
      "acc.zeta",
      "acc.manual-only",
    ]);
    expect(project.ok).toBe(true);
    if (project.ok) {
      expect(project.scope).toBe("project");
      // The criterion no check maps stays visible as a gap.
      expect(project.uncovered).toEqual(["acc.manual-only"]);
      expect(project.unmapped).toEqual(["acc.manual-only"]);
    }
  });

  it("reports every approved criterion no passing check covered", () => {
    const none: ExecutionEvidence = { ...base, status: "conflict", checks: [] };
    const coverage = acceptanceCoverage(none, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.covered).toEqual([]);
      expect(coverage.uncovered).toEqual(approvedAcceptanceIds(profile));
    }
  });
});

describe("source position is a partial relation, not a decision", () => {
  const current: SourcePosition = {
    specRevision: 4,
    sequences: { "session.api": 7, "session.ui": 4 },
  };

  it("calls identical positions the same", () => {
    expect(compareSourcePosition({ ...current }, current)).toBe("same");
  });

  it("orders an older revision and older source behind", () => {
    expect(compareSourcePosition({ ...current, specRevision: 3 }, current)).toBe("behind_revision");
    expect(
      compareSourcePosition(
        { specRevision: 4, sequences: { "session.api": 6, "session.ui": 4 } },
        current,
      ),
    ).toBe("behind_source");
  });

  it("reports divergent, ahead or differing participant sets as incomparable", () => {
    expect(
      compareSourcePosition(
        { specRevision: 4, sequences: { "session.api": 8, "session.ui": 3 } },
        current,
      ),
    ).toBe("incomparable");
    expect(compareSourcePosition({ ...current, specRevision: 5 }, current)).toBe("incomparable");
    expect(
      compareSourcePosition({ specRevision: 4, sequences: { "session.api": 7 } }, current),
    ).toBe("incomparable");
  });

  it("is not a currency verdict: 'same' says nothing about profile or image", () => {
    // Two attempts can share a source position and verify different things.
    expect(compareSourcePosition({ ...current }, current)).toBe("same");
    const differentProfile = { ...base, checkProfileDigest: "9".repeat(64) };
    expect(executionEvidenceProblems(differentProfile, job, profile).length).toBeGreaterThan(0);
  });
});

/** The source position implied by a job's selected participants. */
const positionOf = (j: typeof job): SourcePosition => ({
  specRevision: j.specRevision,
  sequences: Object.fromEntries(j.participants.map((p) => [p.sessionId, p.sequence])),
});

describe("F6: clearing a failure is a checked decision", () => {
  const position = positionOf(job);

  const failure: ExistingFailure = {
    candidateDigest: candidateDigest(job),
    attemptId: "attempt.0",
    failedCheckIds: ["check.contracts"],
    uncoveredAcceptanceIds: ["acc.alpha", "acc.zeta"],
    excludedSessions: [],
  };
  /** The failing candidate ACTUALLY included both sessions. */
  const failureSelection: ResolvedFailureSelection = {
    candidateDigest: candidateDigest(job),
    attemptId: "attempt.0",
    includedSessionIds: ["session.api", "session.ui"],
    excludedSessionIds: [],
  };
  const ordering: AttemptOrdering = { attemptId: "attempt.1", ordinal: 2, currentOrdinal: 2 };

  const clear = (over: Partial<Parameters<typeof decideFailureClearing>[0]> = {}) =>
    decideFailureClearing({
      evidence: base,
      job,
      profile,
      existingFailure: failure,
      failureSelection,
      ordering,
      evidencePosition: position,
      currentPosition: position,
      ...over,
    });

  /** Evidence consistent with an arbitrary job. */
  const evidenceFor = (j: typeof job): ExecutionEvidence => ({
    ...base,
    candidateDigest: candidateDigest(j),
    epochId: j.epochId,
    specRevision: j.specRevision,
    snapshotHashes: candidateSnapshotHashes(j),
    checkProfileDigest: j.checkProfileDigest,
    executedImageDigest: j.runnerImageDigest,
  });

  it("clears when a genuine current validated pass covers the failure", () => {
    const decision = clear();
    expect(decision.reasons).toEqual([]);
    expect(decision.cleared).toBe(true);
  });

  it("F6: refuses a real two-to-one participant reduction with both excluded arrays empty", () => {
    // The reduced candidate simply selects fewer participants. Comparing
    // excludedSessions arrays cannot see this: both are [].
    const narrow = { ...job, participants: [job.participants[0]!] };
    const narrowEvidence = evidenceFor(narrow);
    expect(narrowEvidence.excludedSessions).toEqual([]);
    expect(failureSelection.excludedSessionIds).toEqual([]);

    const decision = clear({
      evidence: narrowEvidence,
      job: narrow,
      evidencePosition: positionOf(narrow),
      currentPosition: positionOf(narrow),
    });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("PARTICIPANTS_DROPPED");
    expect(decision.reasons.find((r) => r.code === "PARTICIPANTS_DROPPED")?.detail).toContain(
      "session.ui",
    );
  });

  it("F6: clears with the same participants carrying newer, different snapshots", () => {
    // A repaired source is EXPECTED to hash differently; requiring equal hashes
    // would make it impossible for any fix to clear anything.
    const repaired = {
      ...job,
      participants: [
        { ...job.participants[0]!, manifestHash: `e${"1".repeat(63)}`, sequence: 8 },
        { ...job.participants[1]!, manifestHash: `d${"2".repeat(63)}`, sequence: 5 },
      ],
    };
    expect(candidateSnapshotHashes(repaired)).not.toEqual(candidateSnapshotHashes(job));

    const decision = clear({
      evidence: evidenceFor(repaired),
      job: repaired,
      evidencePosition: positionOf(repaired),
      currentPosition: positionOf(repaired),
    });
    expect(decision.reasons).toEqual([]);
    expect(decision.cleared).toBe(true);
  });

  it("F6: clears for a legitimate superset of the failing participants", () => {
    const wider = {
      ...job,
      participants: [
        ...job.participants,
        { sessionId: "session.docs", manifestHash: `c${"3".repeat(63)}`, sequence: 2 },
      ],
    };
    const decision = clear({
      evidence: evidenceFor(wider),
      job: wider,
      evidencePosition: positionOf(wider),
      currentPosition: positionOf(wider),
    });
    expect(decision.reasons).toEqual([]);
    expect(decision.cleared).toBe(true);
  });

  it("F6: refuses a resolved selection not bound to the failure's candidate digest", () => {
    const decision = clear({
      failureSelection: { ...failureSelection, candidateDigest: "9".repeat(64) },
    });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("FAILURE_SELECTION_UNBOUND");
  });

  it("F6: treats a missing old selection as a gap, never an assumed empty set", () => {
    const decision = clear({ failureSelection: null });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("MISSING_FAILURE_SELECTION");
  });

  it("refuses a contradictory pass whose check exited nonzero", () => {
    const contradictory = {
      ...base,
      checks: [{ ...passedCheck("check.typecheck"), exitCode: 1 }, passedCheck("check.contracts")],
    };
    const decision = clear({ evidence: contradictory });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("EVIDENCE_INCONSISTENT");
  });

  it("refuses a pass describing a different candidate", () => {
    const decision = clear({ evidence: { ...base, candidateDigest: "d".repeat(64) } });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("NOT_THE_CURRENT_CANDIDATE");
  });

  it("refuses when epoch, profile or image changed even with identical sequences", () => {
    for (const variant of [
      { ...base, epochId: "epoch.9" },
      { ...base, checkProfileDigest: "9".repeat(64) },
      { ...base, executedImageDigest: `sha256:${"9".repeat(64)}` },
    ]) {
      const decision = clear({ evidence: variant });
      expect(decision.cleared).toBe(false);
      expect(decision.reasons.map((r) => r.code)).toContain("EVIDENCE_INCONSISTENT");
    }
  });

  it("refuses a delayed older attempt sharing the same revision and sequences", () => {
    const decision = clear({ ordering: { ...ordering, ordinal: 1, currentOrdinal: 2 } });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("STALE_ATTEMPT");
  });

  it("refuses ordering that describes a different attempt, or is missing", () => {
    expect(clear({ ordering: { ...ordering, attemptId: "attempt.9" } }).cleared).toBe(false);
    const missing = clear({
      ordering: { ...ordering, ordinal: Number.NaN, currentOrdinal: Number.NaN },
    });
    expect(missing.reasons.map((r) => r.code)).toContain("MISSING_ORDERING");
  });

  it("refuses when the failure's checks were not re-proven", () => {
    const decision = clear({
      existingFailure: { ...failure, failedCheckIds: ["check.contracts", "check.absent"] },
    });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("FAILED_CHECKS_NOT_REPROVEN");
  });

  it("refuses coverage narrower than the failure it would clear", () => {
    const decision = clear({
      existingFailure: { ...failure, uncoveredAcceptanceIds: ["acc.alpha", "acc.not-covered"] },
    });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("COVERAGE_TOO_NARROW");
  });

  it("refuses a run that newly excludes a participant", () => {
    const decision = clear({ evidence: { ...base, excludedSessions: ["session.absent"] } });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("PARTICIPANTS_DROPPED");
  });

  it("refuses when the source moved under the evidence", () => {
    const moved: SourcePosition = {
      specRevision: job.specRevision,
      sequences: { ...position.sequences, "session.api": 99 },
    };
    const decision = clear({ currentPosition: moved });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("SOURCE_MOVED");
  });

  it("does not treat a newer source position as proof of broader coverage", () => {
    // Advancing sequences says nothing about which participants were included.
    const narrow = { ...job, participants: [job.participants[0]!] };
    const advanced = {
      ...narrow,
      participants: [{ ...narrow.participants[0]!, sequence: 99 }],
    };
    const decision = clear({
      evidence: evidenceFor(advanced),
      job: advanced,
      evidencePosition: positionOf(advanced),
      currentPosition: positionOf(advanced),
    });
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("PARTICIPANTS_DROPPED");
  });

  it("refuses anything that is not a pass", () => {
    for (const status of ["failed", "queued", "conflict"] as const) {
      expect(clear({ evidence: { ...base, status } }).cleared, status).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Status / exit semantics, per the evidence adoption decision v1              */
/* -------------------------------------------------------------------------- */

const ALL_STATUSES: readonly CandidateStatus[] = [
  "queued",
  "assembling",
  "conflict",
  "checking",
  "passed",
  "failed",
  "cancelled",
  "superseded",
  "incomplete",
  "setup_required",
];

/** A completed passing row for every approved check. */
const allPassedChecks = (): CheckOutcome[] => profile.commands.map((c) => passedCheck(c.checkId));

/** A not_run row for every approved check: null exit, no termination. */
const allNotRunChecks = (): CheckOutcome[] =>
  profile.commands.map((c) => ({
    checkId: c.checkId,
    acceptanceIds: [...c.acceptanceIds],
    exitCode: null,
    result: "not_run" as const,
    evidenceRef: "",
  }));

/** One genuine failure alongside one genuine pass. */
const mixedChecks = (): CheckOutcome[] => [
  passedCheck("check.typecheck"),
  {
    checkId: "check.contracts",
    acceptanceIds: approvedIdsFor("check.contracts"),
    exitCode: 1,
    result: "failed",
    evidenceRef: "log/contracts",
  },
];

describe("status classification covers the wire enum exactly once", () => {
  it("partitions every Candidate.status into exactly one group", () => {
    const groups = [
      PRE_EXECUTION_STATES,
      NON_AUTHORITATIVE_STATES,
      COVERAGE_LIMITED_STATES,
      AUTHORITATIVE_STATES,
    ];
    for (const status of ALL_STATUSES) {
      const hits = groups.filter((g) => g.includes(status)).length;
      expect(hits, `${status} appears in ${String(hits)} groups`).toBe(1);
    }
    expect(groups.flat().toSorted()).toEqual([...ALL_STATUSES].toSorted());
  });

  it("maps each group to its authority", () => {
    for (const s of PRE_EXECUTION_STATES) expect(coverageAuthority(s), s).toBe("none");
    for (const s of NON_AUTHORITATIVE_STATES) expect(coverageAuthority(s), s).toBe("none");
    for (const s of COVERAGE_LIMITED_STATES) expect(coverageAuthority(s), s).toBe("limited");
    for (const s of AUTHORITATIVE_STATES) expect(coverageAuthority(s), s).toBe("current");
  });
});

describe("per-check result / exit / termination table", () => {
  const T = { kind: "timeout", detail: "exceeded the 120s cap" } as const;
  const row = (over: Partial<CheckOutcome>): CheckOutcome => ({
    checkId: "check.typecheck",
    acceptanceIds: approvedIdsFor("check.typecheck"),
    exitCode: 0,
    result: "passed",
    evidenceRef: "log/typecheck",
    ...over,
  });

  const cases: Array<[string, CheckOutcome, string[]]> = [
    ["passed with exit 0", row({}), []],
    ["passed with exit 1", row({ exitCode: 1 }), ["PASSED_WITHOUT_ZERO_EXIT"]],
    ["passed with null exit", row({ exitCode: null }), ["PASSED_WITHOUT_ZERO_EXIT"]],
    ["passed with termination", row({ termination: T }), ["PASSED_WITH_TERMINATION"]],
    ["failed with exit 1", row({ result: "failed", exitCode: 1 }), []],
    ["failed with exit 0", row({ result: "failed", exitCode: 0 }), ["FAILED_WITH_ZERO_EXIT"]],
    [
      "failed with null exit and termination",
      row({ result: "failed", exitCode: null, termination: T }),
      [],
    ],
    [
      "failed with null exit and no termination",
      row({ result: "failed", exitCode: null }),
      ["FAILED_NULL_WITHOUT_TERMINATION"],
    ],
    [
      "failed with an exit AND termination",
      row({ result: "failed", exitCode: 1, termination: T }),
      ["FAILED_EXIT_WITH_TERMINATION"],
    ],
    [
      "not_run with null exit and no evidence ref",
      row({ result: "not_run", exitCode: null, evidenceRef: "" }),
      [],
    ],
    [
      "not_run reporting an exit",
      row({ result: "not_run", exitCode: 0, evidenceRef: "" }),
      ["NOT_RUN_WITH_EXIT"],
    ],
    [
      "not_run reporting termination",
      row({ result: "not_run", exitCode: null, evidenceRef: "", termination: T }),
      ["NOT_RUN_WITH_TERMINATION"],
    ],
    ["completed row without an evidence ref", row({ evidenceRef: "" }), ["MISSING_EVIDENCE_REF"]],
  ];

  for (const [name, check, expected] of cases) {
    it(name, () => {
      expect(checkOutcomeProblems(check).map((p) => p.code)).toEqual(expected);
    });
  }

  it("keeps a null exit distinguishable from a check that never started", () => {
    // Both report exitCode null. Only the termination record separates an
    // interrupted execution from one that never began, and neither invents an
    // exit code for the kill.
    const interrupted = row({ result: "failed", exitCode: null, termination: T });
    const neverStarted = row({ result: "not_run", exitCode: null, evidenceRef: "" });
    expect(interrupted.exitCode).toBeNull();
    expect(neverStarted.exitCode).toBeNull();
    expect(checkOutcomeProblems(interrupted)).toEqual([]);
    expect(checkOutcomeProblems(neverStarted)).toEqual([]);
    expect(interrupted.termination).toBeDefined();
    expect(neverStarted.termination).toBeUndefined();
  });
});

describe("status x observations table", () => {
  const evidenceWith = (status: CandidateStatus, checks: CheckOutcome[]): ExecutionEvidence => ({
    ...base,
    status,
    checks,
  });

  it("pre-execution states accept an empty list or not_run rows only", () => {
    for (const status of PRE_EXECUTION_STATES) {
      expect(
        executionEvidenceProblems(evidenceWith(status, []), job, profile),
        `${status} empty`,
      ).toEqual([]);
      expect(
        executionEvidenceProblems(evidenceWith(status, allNotRunChecks()), job, profile),
        `${status} not_run`,
      ).toEqual([]);
      expect(
        executionEvidenceProblems(evidenceWith(status, allPassedChecks()), job, profile).map(
          (p) => p.code,
        ),
        `${status} completed`,
      ).toContain("COMPLETED_CHECK_BEFORE_EXECUTION");
    }
  });

  it("pre-execution coverage is never authoritative, even with not_run rows", () => {
    for (const status of PRE_EXECUTION_STATES) {
      const coverage = acceptanceCoverage(evidenceWith(status, allNotRunChecks()), job, profile);
      expect(coverage.ok).toBe(true);
      if (coverage.ok) {
        expect(coverage.authority, status).toBe("none");
        expect(coverage.covered).toEqual([]);
        expect(coverage.observedPassedAcceptanceIds).toEqual([]);
        expect(coverage.uncovered).toEqual(approvedAcceptanceIds(profile));
      }
    }
  });

  it("non-authoritative states may retain consistent observations but earn nothing", () => {
    // This is the reported defect: a superseded record carrying honest passing
    // observations validated clean and was handed full coverage.
    for (const status of NON_AUTHORITATIVE_STATES) {
      const evidence = evidenceWith(status, allPassedChecks());
      expect(executionEvidenceProblems(evidence, job, profile), status).toEqual([]);
      const coverage = acceptanceCoverage(evidence, job, profile);
      expect(coverage.ok).toBe(true);
      if (coverage.ok) {
        expect(coverage.authority, status).toBe("none");
        expect(coverage.covered, status).toEqual([]);
        // Historical observations remain visible without becoming coverage.
        expect(coverage.observedPassedAcceptanceIds, status).toEqual(
          approvedAcceptanceIds(profile),
        );
        expect(coverage.uncovered).toEqual(approvedAcceptanceIds(profile));
        expect(coverage.authorityReason).toContain(status);
      }
    }
  });

  it("S2: incomplete reports no coverage, keeping observations separate", () => {
    // covered means AUTHORITATIVE coverage only. The subset success is real and
    // preserved, but as an observation; failures stay in evidence.checks.
    const evidence = evidenceWith("incomplete", mixedChecks());
    expect(executionEvidenceProblems(evidence, job, profile)).toEqual([]);
    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("limited");
      expect(coverage.covered).toEqual([]);
      expect(coverage.observedPassedAcceptanceIds).toEqual(["acc.compiles"]);
      // uncovered comes from authoritative covered, so the observed criterion
      // is NOT hidden: it is still unverified.
      expect(coverage.uncovered).toEqual(approvedAcceptanceIds(profile));
      expect(coverage.uncovered).toContain("acc.compiles");
    }
    // The failure itself was never at risk of being lost; it lives here.
    expect(evidence.checks.some((c) => c.result === "failed")).toBe(true);
  });

  it("a complete failed candidate keeps its properly scoped passed-check coverage", () => {
    const evidence = evidenceWith("failed", mixedChecks());
    expect(executionEvidenceProblems(evidence, job, profile)).toEqual([]);
    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("current");
      expect(coverage.covered).toEqual(["acc.compiles"]);
      expect(coverage.observedPassedAcceptanceIds).toEqual(["acc.compiles"]);
      expect(coverage.uncovered).toEqual(["acc.alpha", "acc.zeta"]);
    }
  });

  it("passed requires an actual exit 0 for every approved check", () => {
    const notZero = evidenceWith("passed", [
      { ...passedCheck("check.typecheck"), result: "failed", exitCode: 1 },
      passedCheck("check.contracts"),
    ]);
    expect(executionEvidenceProblems(notZero, job, profile).map((p) => p.code)).toContain(
      "PASSED_WITHOUT_FULL_COVERAGE",
    );

    const missing = evidenceWith("passed", [passedCheck("check.typecheck")]);
    expect(executionEvidenceProblems(missing, job, profile).map((p) => p.code)).toContain(
      "PASSED_WITHOUT_FULL_COVERAGE",
    );
  });

  it("passed may not conceal an excluded expected participant", () => {
    // Such a candidate is incomplete; calling it passed claims coverage it
    // never had.
    const concealed: ExecutionEvidence = {
      ...base,
      status: "passed",
      excludedSessions: ["session.docs"],
    };
    expect(executionEvidenceProblems(concealed, job, profile).map((p) => p.code)).toContain(
      "PASSED_WITH_EXCLUDED_PARTICIPANTS",
    );

    // The same record as incomplete is legitimate, and coverage-limited.
    const honest = acceptanceCoverage({ ...concealed, status: "incomplete" }, job, profile);
    expect(honest.ok).toBe(true);
    if (honest.ok) expect(honest.authority).toBe("limited");
  });

  it("failed still requires an actual failure", () => {
    expect(
      executionEvidenceProblems(evidenceWith("failed", allPassedChecks()), job, profile).map(
        (p) => p.code,
      ),
    ).toContain("FAILED_WITHOUT_A_FAILURE");
  });
});

describe("clearing is gated on authority, not on the absence of a contradiction", () => {
  const position = positionOf(job);
  const failure: ExistingFailure = {
    candidateDigest: candidateDigest(job),
    attemptId: "attempt.0",
    failedCheckIds: ["check.contracts"],
    uncoveredAcceptanceIds: ["acc.alpha", "acc.zeta"],
    excludedSessions: [],
  };
  const failureSelection: ResolvedFailureSelection = {
    candidateDigest: candidateDigest(job),
    attemptId: "attempt.0",
    includedSessionIds: ["session.api", "session.ui"],
    excludedSessionIds: [],
  };

  const decide = (status: CandidateStatus) =>
    decideFailureClearing({
      evidence: { ...base, status },
      job,
      profile,
      existingFailure: failure,
      failureSelection,
      ordering: { attemptId: base.attemptId, ordinal: 2, currentOrdinal: 2 },
      evidencePosition: position,
      currentPosition: position,
    });

  it("refuses every non-authoritative status even though the record is consistent", () => {
    for (const status of NON_AUTHORITATIVE_STATES) {
      const decision = decide(status);
      expect(decision.cleared, status).toBe(false);
      expect(decision.reasons.map((r) => r.code)).toContain("NOT_AUTHORITATIVE");
    }
  });

  it("refuses a coverage-limited status", () => {
    const decision = decide("incomplete");
    expect(decision.cleared).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("COVERAGE_LIMITED");
  });

  it("still clears a genuine current pass", () => {
    const decision = decide("passed");
    expect(decision.reasons).toEqual([]);
    expect(decision.cleared).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* S1: runtime validation of the CheckOutcome boundary                         */
/* -------------------------------------------------------------------------- */

/** A failed row with a null exit, carrying the given termination value. */
const failedNull = (termination: unknown): unknown => ({
  checkId: "check.contracts",
  acceptanceIds: ["acc.alpha", "acc.zeta"],
  exitCode: null,
  result: "failed",
  evidenceRef: "synthetic",
  termination,
});

/** A valid failed row, with the given fields overridden. */
const outcomeRow = (over: Record<string, unknown>): unknown => ({
  checkId: "check.contracts",
  acceptanceIds: ["acc.alpha", "acc.zeta"],
  exitCode: 1,
  result: "failed",
  evidenceRef: "synthetic",
  ...over,
});

describe("S1: malformed termination is refused with typed problems", () => {
  const cases: Array<[string, unknown, string]> = [
    ["null", null, "BAD_TERMINATION"],
    ["an array", [], "BAD_TERMINATION"],
    ["a string", "timeout", "BAD_TERMINATION"],
    ["an empty record", {}, "BAD_TERMINATION_KIND"],
    ["an unknown kind", { kind: "banana", detail: "x" }, "BAD_TERMINATION_KIND"],
    ["a non-string kind", { kind: 1, detail: "x" }, "BAD_TERMINATION_KIND"],
    ["an empty detail", { kind: "timeout", detail: "" }, "BAD_TERMINATION_DETAIL"],
    ["a non-string detail", { kind: "timeout", detail: 42 }, "BAD_TERMINATION_DETAIL"],
    [
      "a detail over the byte bound",
      { kind: "timeout", detail: "x".repeat(100_000) },
      "BAD_TERMINATION_DETAIL",
    ],
    [
      "a detail with an unpaired surrogate",
      { kind: "timeout", detail: "\uD800" },
      "BAD_TERMINATION_DETAIL",
    ],
    ["extra fields", { kind: "timeout", detail: "x", extra: 1 }, "BAD_TERMINATION"],
  ];

  for (const [name, termination, expected] of cases) {
    it(`refuses ${name}`, () => {
      const codes = checkOutcomeProblems(failedNull(termination)).map((p) => p.code);
      expect(codes).toContain(expected);
      // A failed row with a null exit and an invalid record is not a valid
      // started-interruption either.
      expect(codes).toContain("FAILED_NULL_WITHOUT_TERMINATION");
    });
  }

  it("bounds detail by UTF-8 bytes, not by code units", () => {
    // Each of these is one code point but four UTF-8 bytes.
    const justOver = "\u{1F600}".repeat(MAX_TERMINATION_DETAIL_BYTES / 4 + 1);
    const justUnder = "\u{1F600}".repeat(MAX_TERMINATION_DETAIL_BYTES / 4);
    expect(new TextEncoder().encode(justUnder).length).toBe(MAX_TERMINATION_DETAIL_BYTES);
    expect(
      checkOutcomeProblems(failedNull({ kind: "timeout", detail: justOver })).map((p) => p.code),
    ).toContain("BAD_TERMINATION_DETAIL");
    expect(checkOutcomeProblems(failedNull({ kind: "timeout", detail: justUnder }))).toEqual([]);
  });

  it("accepts every allowed kind", () => {
    for (const kind of TERMINATION_KINDS) {
      expect(checkOutcomeProblems(failedNull({ kind, detail: "runner reported" })), kind).toEqual(
        [],
      );
    }
  });
});

describe("S1: exit code, result and row shape are validated without coercion", () => {
  it("refuses an exit code that is not null or a non-negative safe integer", () => {
    for (const exitCode of ["oops", 1.25, -3, Number.NaN, Number.MAX_SAFE_INTEGER + 1, true, {}]) {
      expect(
        checkOutcomeProblems(outcomeRow({ exitCode })).map((p) => p.code),
        JSON.stringify(exitCode) ?? typeof exitCode,
      ).toContain("BAD_EXIT_CODE");
    }
  });

  it("accepts a real non-negative exit code", () => {
    for (const exitCode of [1, 2, 127, 255]) {
      expect(checkOutcomeProblems(outcomeRow({ exitCode })), String(exitCode)).toEqual([]);
    }
  });

  it("refuses a result outside the exact enum", () => {
    for (const result of ["PASSED", "ok", "Passed", null, 1, undefined]) {
      expect(
        checkOutcomeProblems(outcomeRow({ result })).map((p) => p.code),
        String(result),
      ).toContain("BAD_RESULT");
    }
  });

  it("refuses a malformed row with a typed problem, never a TypeError", () => {
    for (const bad of [null, 42, "row", [], true]) {
      let codes: string[] = [];
      expect(() => {
        codes = checkOutcomeProblems(bad).map((p) => p.code);
      }, JSON.stringify(bad)).not.toThrow();
      expect(codes).toEqual(["BAD_CHECK_OUTCOME"]);
    }
  });

  it("refuses unknown fields, a bad checkId, bad acceptanceIds and a bad evidenceRef", () => {
    expect(checkOutcomeProblems(outcomeRow({ smuggled: 1 })).map((p) => p.code)).toContain(
      "BAD_CHECK_OUTCOME",
    );
    expect(checkOutcomeProblems(outcomeRow({ checkId: "" })).map((p) => p.code)).toContain(
      "BAD_CHECK_ID",
    );
    expect(
      checkOutcomeProblems(outcomeRow({ acceptanceIds: "acc.alpha" })).map((p) => p.code),
    ).toContain("BAD_ACCEPTANCE_IDS");
    expect(checkOutcomeProblems(outcomeRow({ acceptanceIds: [1] })).map((p) => p.code)).toContain(
      "BAD_ACCEPTANCE_IDS",
    );
    expect(checkOutcomeProblems(outcomeRow({ evidenceRef: 7 })).map((p) => p.code)).toContain(
      "BAD_EVIDENCE_REF",
    );
  });

  it("preserves the valid controls", () => {
    expect(checkOutcomeProblems(outcomeRow({}))).toEqual([]);
    expect(
      checkOutcomeProblems(
        outcomeRow({
          exitCode: null,
          termination: { kind: "killed", detail: "container cancelled" },
        }),
      ),
    ).toEqual([]);
    expect(
      checkOutcomeProblems(outcomeRow({ result: "not_run", exitCode: null, evidenceRef: "" })),
    ).toEqual([]);
  });
});

describe("S1: the whole-attempt entry points refuse malformed rows too", () => {
  const withRow = (over: Record<string, unknown>): ExecutionEvidence =>
    ({
      ...base,
      status: "failed",
      checks: [
        passedCheck("check.typecheck"),
        {
          checkId: "check.contracts",
          acceptanceIds: approvedIdsFor("check.contracts"),
          exitCode: null,
          result: "failed",
          evidenceRef: "log/contracts",
          ...over,
        },
      ],
    }) as unknown as ExecutionEvidence;

  it("a mixed attempt with termination:null no longer validates or earns coverage", () => {
    // Before: this returned [] and earned current scoped coverage.
    const evidence = withRow({ termination: null });
    const codes = executionEvidenceProblems(evidence, job, profile).map((p) => p.code);
    expect(codes).toContain("BAD_TERMINATION");
    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(false);
    if (!coverage.ok) expect(coverage.problems.map((p) => p.code)).toContain("BAD_TERMINATION");
  });

  it("propagates every malformed-row code through executionEvidenceProblems", () => {
    for (const [over, expected] of [
      [{ termination: { kind: "banana", detail: "x" } }, "BAD_TERMINATION_KIND"],
      [{ exitCode: "oops" }, "BAD_EXIT_CODE"],
      [{ result: "PASSED" }, "BAD_RESULT"],
      [{ smuggled: true }, "BAD_CHECK_OUTCOME"],
    ] as Array<[Record<string, unknown>, string]>) {
      expect(
        executionEvidenceProblems(withRow(over), job, profile).map((p) => p.code),
        expected,
      ).toContain(expected);
    }
  });

  it("does not draw status conclusions from rows that failed shape validation", () => {
    // A garbage result must not also produce FAILED_WITHOUT_A_FAILURE or
    // PASSED_WITHOUT_FULL_COVERAGE, which would be conclusions about nonsense.
    const codes = executionEvidenceProblems(withRow({ result: "PASSED" }), job, profile).map(
      (p) => p.code,
    );
    expect(codes).toContain("BAD_RESULT");
    expect(codes).not.toContain("FAILED_WITHOUT_A_FAILURE");
    expect(codes).not.toContain("PASSED_WITHOUT_FULL_COVERAGE");
  });

  it("still accepts a genuine started-interruption inside a mixed attempt", () => {
    const evidence = withRow({ termination: { kind: "timeout", detail: "exceeded the 120s cap" } });
    expect(executionEvidenceProblems(evidence, job, profile)).toEqual([]);
    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("current");
      expect(coverage.covered).toEqual(["acc.compiles"]);
    }
  });
});

describe("a failed label does not prove a complete selection", () => {
  const mixedFailed = (excludedSessions: string[]): ExecutionEvidence => ({
    ...base,
    status: "failed",
    excludedSessions,
    checks: mixedChecks(),
  });

  it("makes a failed record with an expected-participant exclusion coverage-limited", () => {
    // `failed` says a check failed; it says nothing about whether every
    // expected participant was in the selection.
    const evidence = mixedFailed(["session.expected"]);
    expect(executionEvidenceProblems(evidence, job, profile)).toEqual([]);

    const coverage = acceptanceCoverage(evidence, job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("limited");
      expect(coverage.covered).toEqual([]);
      // The observation is real and preserved, just not verification.
      expect(coverage.observedPassedAcceptanceIds).toEqual(["acc.compiles"]);
      expect(coverage.uncovered).toEqual(approvedAcceptanceIds(profile));
      expect(coverage.authorityReason).toContain("session.expected");
    }
  });

  it("keeps current scoped coverage for a genuinely complete failed candidate", () => {
    const coverage = acceptanceCoverage(mixedFailed([]), job, profile);
    expect(coverage.ok).toBe(true);
    if (coverage.ok) {
      expect(coverage.authority).toBe("current");
      expect(coverage.covered).toEqual(["acc.compiles"]);
    }
  });

  it("keeps passed with exclusions inconsistent rather than merely limited", () => {
    expect(
      executionEvidenceProblems(
        { ...base, excludedSessions: ["session.expected"] },
        job,
        profile,
      ).map((p) => p.code),
    ).toContain("PASSED_WITH_EXCLUDED_PARTICIPANTS");
  });

  it("separates status classification from whole-evidence eligibility", () => {
    // coverageAuthority answers only "what does this status imply"; the record
    // itself can still be ineligible.
    const evidence = mixedFailed(["session.expected"]);
    expect(coverageAuthority("failed")).toBe("current");
    expect(evidenceAuthority(evidence)).toBe("limited");
    expect(evidenceAuthority(mixedFailed([]))).toBe("current");
    // An empty exclusion list is the record's claim, not proof of completeness;
    // no universe is invented to check it against.
    expect(evidenceAuthority({ ...base, status: "incomplete" })).toBe("limited");
    expect(evidenceAuthority({ ...base, status: "superseded" })).toBe("none");
  });

  it("refuses to clear a failure from a record that excluded a participant", () => {
    const position = positionOf(job);
    const decision = decideFailureClearing({
      evidence: { ...base, excludedSessions: [] },
      job,
      profile,
      existingFailure: {
        candidateDigest: candidateDigest(job),
        attemptId: "attempt.0",
        failedCheckIds: ["check.contracts"],
        uncoveredAcceptanceIds: ["acc.alpha", "acc.zeta"],
        excludedSessions: ["session.expected"],
      },
      failureSelection: {
        candidateDigest: candidateDigest(job),
        attemptId: "attempt.0",
        includedSessionIds: ["session.api", "session.ui"],
        excludedSessionIds: ["session.expected"],
      },
      ordering: { attemptId: base.attemptId, ordinal: 2, currentOrdinal: 2 },
      evidencePosition: position,
      currentPosition: position,
    });
    // The new record is complete, so it may clear the older narrower failure.
    expect(decision.cleared).toBe(true);

    // But a record that itself excluded a participant cannot clear anything.
    const limited = decideFailureClearing({
      evidence: {
        ...base,
        status: "failed",
        checks: mixedChecks(),
        excludedSessions: ["session.expected"],
      },
      job,
      profile,
      existingFailure: {
        candidateDigest: candidateDigest(job),
        attemptId: "attempt.0",
        failedCheckIds: ["check.contracts"],
        uncoveredAcceptanceIds: [],
        excludedSessions: ["session.expected"],
      },
      failureSelection: {
        candidateDigest: candidateDigest(job),
        attemptId: "attempt.0",
        includedSessionIds: ["session.api", "session.ui"],
        excludedSessionIds: ["session.expected"],
      },
      ordering: { attemptId: base.attemptId, ordinal: 2, currentOrdinal: 2 },
      evidencePosition: position,
      currentPosition: position,
    });
    expect(limited.cleared).toBe(false);
    expect(limited.reasons.map((r) => r.code)).toContain("COVERAGE_LIMITED");
  });
});
