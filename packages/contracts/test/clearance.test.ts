import { describe, expect, it } from "vitest";
import {
  failureClearanceCaseProblems,
  matchFailureClearances,
  type ClearanceMatchInputs,
  type FailureClearanceCase,
} from "../src/clearance.js";
import type {
  CandidateStatus,
  CheckOutcome,
  ExecutionEvidence,
  SourcePosition,
} from "../src/evidence.js";
import { GOLDEN_CHECK_PROFILE, GOLDEN_RUNNER_JOB } from "../src/fixtures.js";
import { candidateDigest, candidateSnapshotHashes, checkProfileDigest } from "../src/runnerjob.js";
import type { CheckProfile, RunnerJob } from "../src/runnerjob.js";

/**
 * Per-persisted-failure clearance.
 *
 * The defect these tests exist for: a bare clearedCheckIds list plus "is this
 * the current attempt" clears every failure that mentions the check. Two
 * failures can name the same check and still deserve opposite answers.
 */

const job = GOLDEN_RUNNER_JOB;
const profile = GOLDEN_CHECK_PROFILE;

const approvedIdsFor = (checkId: string): string[] => [
  ...(profile.commands.find((c) => c.checkId === checkId)?.acceptanceIds ?? []),
];

const passed = (checkId: string, acceptanceIds = approvedIdsFor(checkId)): CheckOutcome => ({
  checkId,
  acceptanceIds,
  exitCode: 0,
  result: "passed",
  evidenceRef: `log/${checkId}`,
});

const failed = (checkId: string, acceptanceIds = approvedIdsFor(checkId)): CheckOutcome => ({
  checkId,
  acceptanceIds,
  exitCode: 1,
  result: "failed",
  evidenceRef: `log/${checkId}`,
});

const passingEvidence: ExecutionEvidence = {
  candidateDigest: candidateDigest(job),
  attemptId: "attempt.7",
  epochId: job.epochId,
  specRevision: job.specRevision,
  snapshotHashes: candidateSnapshotHashes(job),
  checkProfileDigest: job.checkProfileDigest,
  executedImageDigest: job.runnerImageDigest,
  status: "passed",
  checks: [passed("check.typecheck"), passed("check.contracts")],
  excludedSessions: [],
};

const position: SourcePosition = {
  specRevision: job.specRevision,
  sequences: Object.fromEntries(job.participants.map((p) => [p.sessionId, p.sequence])),
};

/** The failing candidate actually included both sessions. */
const bothSessions = ["session.api", "session.ui"];

function caseFor(over: Partial<FailureClearanceCase> = {}): FailureClearanceCase {
  return {
    identity: { findingId: "finding.a", version: 3 },
    persistedVersion: 3,
    failure: {
      candidateDigest: "a".repeat(64),
      attemptId: "attempt.1",
      failedCheckIds: ["check.contracts"],
      uncoveredAcceptanceIds: ["acc.alpha", "acc.zeta"],
      excludedSessions: [],
    },
    selection: {
      candidateDigest: "a".repeat(64),
      attemptId: "attempt.1",
      includedSessionIds: bothSessions,
      excludedSessionIds: [],
    },
    ...over,
  };
}

const baseInputs: ClearanceMatchInputs = {
  evidence: passingEvidence,
  job,
  profile,
  ordering: { attemptId: passingEvidence.attemptId, ordinal: 9, currentOrdinal: 9 },
  evidencePosition: position,
  currentPosition: position,
  cases: [caseFor()],
};

function match(over: Partial<ClearanceMatchInputs> = {}) {
  return matchFailureClearances({ ...baseInputs, ...over });
}

function codesOf(result: ReturnType<typeof matchFailureClearances>, findingId: string): string[] {
  if (!result.ok) throw new Error("expected a well-formed match");
  const record = result.records.find((r) => r.findingId === findingId);
  if (record === undefined) throw new Error(`no record for ${findingId}`);
  return record.reasons.map((r) => r.code);
}

describe("legitimate progress still clears", () => {
  it("clears a fully re-proven failure and records both sides of the transition", () => {
    const result = match();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records).toHaveLength(1);
    expect(result.approved).toHaveLength(1);
    expect(result.records[0]).toEqual({
      findingId: "finding.a",
      failureVersion: 3,
      previousCandidateDigest: "a".repeat(64),
      previousAttemptId: "attempt.1",
      currentCandidateDigest: candidateDigest(job),
      currentAttemptId: "attempt.7",
      currentOrdinal: 9,
      cleared: true,
      reasons: [],
    });
  });

  it("returns one record per case, in the order supplied", () => {
    const result = match({
      cases: [
        caseFor({ identity: { findingId: "finding.b", version: 1 }, persistedVersion: 1 }),
        caseFor(),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(result.records.map((r) => r.findingId)).toEqual(["finding.b", "finding.a"]);
  });
});

describe("two failures on the same check do not share a clearance", () => {
  /**
   * Both name check.contracts. They differ ONLY in the previous participant
   * selection: finding.b's failing candidate included a session this candidate
   * does not. A clearedCheckIds list would clear both.
   */
  it("clears the contained one and refuses the one whose participant was dropped", () => {
    const result = match({
      cases: [
        caseFor(),
        caseFor({
          identity: { findingId: "finding.b", version: 1 },
          persistedVersion: 1,
          failure: {
            candidateDigest: "b".repeat(64),
            attemptId: "attempt.2",
            failedCheckIds: ["check.contracts"],
            uncoveredAcceptanceIds: ["acc.alpha"],
            excludedSessions: [],
          },
          selection: {
            candidateDigest: "b".repeat(64),
            attemptId: "attempt.2",
            includedSessionIds: [...bothSessions, "session.worker"],
            excludedSessionIds: [],
          },
        }),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(result.approved.map((r) => r.findingId)).toEqual(["finding.a"]);
    expect(codesOf(result, "finding.a")).toEqual([]);
    expect(codesOf(result, "finding.b")).toContain("PARTICIPANTS_DROPPED");
  });

  it("refuses the one whose persisted record moved, and clears the other", () => {
    const result = match({
      cases: [
        caseFor(),
        caseFor({
          identity: { findingId: "finding.b", version: 4 },
          // Re-read in the apply transaction: someone rewrote the finding.
          persistedVersion: 5,
        }),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(result.approved.map((r) => r.findingId)).toEqual(["finding.a"]);
    expect(codesOf(result, "finding.b")).toEqual(["FAILURE_VERSION_CHANGED"]);
  });

  it("refuses a selection resolved for a different attempt of the same candidate", () => {
    // A retry shares candidateDigest. Only attemptId separates the two.
    const result = match({
      cases: [
        caseFor({
          identity: { findingId: "finding.retry", version: 1 },
          persistedVersion: 1,
          selection: {
            candidateDigest: "a".repeat(64),
            attemptId: "attempt.1.retry",
            includedSessionIds: bothSessions,
            excludedSessionIds: [],
          },
        }),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.retry")).toContain("FAILURE_SELECTION_UNBOUND");
  });

  it("refuses an unknown prior selection rather than assuming an empty one", () => {
    const result = match({ cases: [caseFor({ selection: null })] });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toEqual(["MISSING_FAILURE_SELECTION"]);
  });

  it("refuses the same finding twice", () => {
    const result = match({ cases: [caseFor(), caseFor()] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toContain("DUPLICATE_FAILURE_CASE");
  });
});

describe("a complete failed candidate may clear one failure and stay failed", () => {
  /**
   * check.typecheck passes, check.contracts fails. The prior failure was about
   * check.typecheck only, and is genuinely re-proven; the candidate itself is
   * still failed on an unrelated check, and nothing here changes that.
   */
  const mixed: ExecutionEvidence = {
    ...passingEvidence,
    status: "failed",
    checks: [passed("check.typecheck"), failed("check.contracts")],
  };

  const typecheckFailure = caseFor({
    identity: { findingId: "finding.tc", version: 2 },
    persistedVersion: 2,
    failure: {
      candidateDigest: "a".repeat(64),
      attemptId: "attempt.1",
      failedCheckIds: ["check.typecheck"],
      uncoveredAcceptanceIds: ["acc.compiles"],
      excludedSessions: [],
    },
  });

  it("clears the re-proven failure", () => {
    const result = match({ evidence: mixed, cases: [typecheckFailure] });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.tc")).toEqual([]);
    expect(result.approved).toHaveLength(1);
  });

  it("does not touch the candidate's own status", () => {
    // The helper is pure; the failing check remains in the evidence, unmodified.
    const result = match({ evidence: mixed, cases: [typecheckFailure] });
    expect(result.ok).toBe(true);
    expect(mixed.status).toBe("failed");
    expect(mixed.checks.filter((c) => c.result === "failed")).toHaveLength(1);
  });

  it("still refuses a failure that names the check this candidate is failing", () => {
    const result = match({ evidence: mixed, cases: [caseFor()] });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("FAILED_CHECKS_NOT_REPROVEN");
  });

  it("refuses a failed row with a null exit and a genuine termination", () => {
    // Interrupted execution. It is not a semantic assertion pass, and the check
    // it names is therefore not re-proven.
    const interrupted: ExecutionEvidence = {
      ...passingEvidence,
      status: "failed",
      checks: [
        passed("check.typecheck"),
        {
          checkId: "check.contracts",
          acceptanceIds: approvedIdsFor("check.contracts"),
          exitCode: null,
          result: "failed",
          evidenceRef: "log/check.contracts",
          termination: { kind: "timeout", detail: "exceeded 120s" },
        },
      ],
    };
    const result = match({ evidence: interrupted, cases: [caseFor()] });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("FAILED_CHECKS_NOT_REPROVEN");
  });
});

describe("one passing check does not re-prove a criterion two checks back", () => {
  /**
   * acc.shared is mapped by BOTH commands. acceptanceCoverage credits it as an
   * observation as soon as one of them passes, which is right for reporting and
   * wrong for displacing a failure.
   */
  const dualProfile: CheckProfile = {
    ...profile,
    commands: [
      { ...profile.commands[0]!, acceptanceIds: ["acc.shared"] },
      { ...profile.commands[1]!, acceptanceIds: ["acc.shared"] },
    ],
  };
  const dualJob: RunnerJob = { ...job, checkProfileDigest: checkProfileDigest(dualProfile) };
  const dualEvidence: ExecutionEvidence = {
    ...passingEvidence,
    candidateDigest: candidateDigest(dualJob),
    checkProfileDigest: dualJob.checkProfileDigest,
    status: "failed",
    checks: [passed("check.typecheck", ["acc.shared"]), failed("check.contracts", ["acc.shared"])],
  };

  it("refuses when the criterion's other approved check is still failing", () => {
    const result = matchFailureClearances({
      evidence: dualEvidence,
      job: dualJob,
      profile: dualProfile,
      ordering: { attemptId: dualEvidence.attemptId, ordinal: 9, currentOrdinal: 9 },
      evidencePosition: position,
      currentPosition: position,
      cases: [
        caseFor({
          failure: {
            candidateDigest: "a".repeat(64),
            attemptId: "attempt.1",
            failedCheckIds: ["check.typecheck"],
            uncoveredAcceptanceIds: ["acc.shared"],
            excludedSessions: [],
          },
        }),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("ACCEPTANCE_NOT_FULLY_REPROVEN");
    expect(result.approved).toEqual([]);
  });

  it("clears once both approved checks pass", () => {
    const result = matchFailureClearances({
      evidence: {
        ...dualEvidence,
        status: "passed",
        checks: [
          passed("check.typecheck", ["acc.shared"]),
          passed("check.contracts", ["acc.shared"]),
        ],
      },
      job: dualJob,
      profile: dualProfile,
      ordering: { attemptId: dualEvidence.attemptId, ordinal: 9, currentOrdinal: 9 },
      evidencePosition: position,
      currentPosition: position,
      cases: [
        caseFor({
          failure: {
            candidateDigest: "a".repeat(64),
            attemptId: "attempt.1",
            failedCheckIds: ["check.typecheck"],
            uncoveredAcceptanceIds: ["acc.shared"],
            excludedSessions: [],
          },
        }),
      ],
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toEqual([]);
  });
});

describe("ordering is server-assigned, and a delayed attempt clears nothing", () => {
  it("refuses an attempt that is no longer current", () => {
    const result = match({
      ordering: { attemptId: passingEvidence.attemptId, ordinal: 8, currentOrdinal: 9 },
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("STALE_ATTEMPT");
  });

  it("refuses ordinals that are not positive safe integers", () => {
    for (const ordinal of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const result = match({
        ordering: { attemptId: passingEvidence.attemptId, ordinal, currentOrdinal: ordinal },
      });
      if (!result.ok) throw new Error("expected a well-formed match");
      expect(codesOf(result, "finding.a"), String(ordinal)).toContain("MISSING_ORDERING");
    }
  });

  it("refuses ordering that describes a different attempt", () => {
    const result = match({
      ordering: { attemptId: "attempt.other", ordinal: 9, currentOrdinal: 9 },
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("ORDERING_NOT_FOR_THIS_ATTEMPT");
  });

  it("refuses when the source has moved", () => {
    const result = match({
      currentPosition: { ...position, specRevision: position.specRevision + 1 },
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("SOURCE_MOVED");
  });
});

describe("non-authoritative and coverage-limited evidence clears nothing", () => {
  const statuses: CandidateStatus[] = [
    "queued",
    "assembling",
    "conflict",
    "setup_required",
    "checking",
    "cancelled",
    "superseded",
    "incomplete",
  ];

  it.each(statuses)("refuses status %s", (status) => {
    const result = match({ evidence: { ...passingEvidence, status } });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(result.approved).toEqual([]);
    expect(codesOf(result, "finding.a").length).toBeGreaterThan(0);
  });

  it("refuses a record that excluded an expected participant", () => {
    const result = match({
      evidence: { ...passingEvidence, status: "failed", excludedSessions: ["session.expected"] },
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("COVERAGE_LIMITED");
    expect(result.approved).toEqual([]);
  });

  it("refuses evidence that describes a different candidate", () => {
    const result = match({
      evidence: { ...passingEvidence, candidateDigest: "9".repeat(64) },
    });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("EVIDENCE_INCONSISTENT");
    expect(result.approved).toEqual([]);
  });

  it("refuses a profile that is not the job's approved profile", () => {
    const other: CheckProfile = { ...profile, profileId: "profile.other" };
    const result = match({ profile: other });
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(codesOf(result, "finding.a")).toContain("EVIDENCE_INCONSISTENT");
  });
});

describe("malformed boundary values are typed problems, not TypeErrors", () => {
  const malformed: Array<[string, unknown]> = [
    ["null", null],
    ["an array", []],
    ["a string", "finding.a"],
    ["a missing identity", { ...caseFor(), identity: undefined }],
    ["a non-object identity", { ...caseFor(), identity: "finding.a" }],
    ["an empty findingId", { ...caseFor(), identity: { findingId: "", version: 1 } }],
    ["a zero version", { ...caseFor(), identity: { findingId: "f", version: 0 } }],
    ["a fractional version", { ...caseFor(), identity: { findingId: "f", version: 1.5 } }],
    ["a string persistedVersion", { ...caseFor(), persistedVersion: "3" }],
    ["a missing failure", { ...caseFor(), failure: undefined }],
    [
      "a failure with a non-array checks list",
      { ...caseFor(), failure: { ...caseFor().failure, failedCheckIds: "check.contracts" } },
    ],
    [
      "a failure with a non-string check id",
      { ...caseFor(), failure: { ...caseFor().failure, failedCheckIds: [7] } },
    ],
    ["a selection that is an array", { ...caseFor(), selection: [] }],
    [
      "a selection missing its attempt",
      { ...caseFor(), selection: { ...caseFor().selection, attemptId: undefined } },
    ],
    [
      "a selection with a lone surrogate session id",
      {
        ...caseFor(),
        selection: { ...caseFor().selection, includedSessionIds: ["session.\uD800"] },
      },
    ],
  ];

  it.each(malformed)("refuses %s", (_label, value) => {
    expect(failureClearanceCaseProblems(value).length).toBeGreaterThan(0);
  });

  it("accepts a well-formed case, including a null selection", () => {
    expect(failureClearanceCaseProblems(caseFor())).toEqual([]);
    expect(failureClearanceCaseProblems(caseFor({ selection: null }))).toEqual([]);
  });

  it("reports malformed cases by index and computes no decisions", () => {
    const result = matchFailureClearances({
      evidence: passingEvidence,
      job,
      profile,
      ordering: { attemptId: passingEvidence.attemptId, ordinal: 9, currentOrdinal: 9 },
      evidencePosition: position,
      currentPosition: position,
      cases: [caseFor(), { ...caseFor(), identity: undefined } as unknown as FailureClearanceCase],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.detail.startsWith("case 1:"))).toBe(true);
  });

  it("does not throw on any malformed input", () => {
    for (const [, value] of malformed) {
      expect(() => failureClearanceCaseProblems(value)).not.toThrow();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* C1: the matcher boundary itself                                             */
/* -------------------------------------------------------------------------- */

/**
 * Coordinator 1 reproduced this against the BUILT export:
 *
 *   matchFailureClearances({ cases: [null] })
 *   -> TypeError: Cannot read properties of null (reading 'identity')
 *
 * failureClearanceCaseProblems(null) already returned a typed problem, but the
 * matcher collected those problems, then entered the duplicate-identity scan,
 * and only returned afterwards. The scan read `c.identity?.findingId` — optional
 * chaining that starts one property too late — so a null row threw before the
 * problems it had already produced were ever returned. The documented
 * malformed-row guarantee was therefore false.
 *
 * Four more inputs to the same entry point threw for the same reason: an
 * undefined row, a sparse array (forEach/map/every all SKIP holes), a missing
 * `cases`, and a non-array `cases`. A null input and a garbage job threw from
 * `input.cases` and from `candidateDigest` respectively.
 */
function bad(value: unknown): { ok: boolean; codes: string[] } {
  const result = matchFailureClearances(value as ClearanceMatchInputs);
  return { ok: result.ok, codes: result.ok ? [] : result.problems.map((p) => p.code) };
}

describe("C1: no malformed input reaches a dereference or a decision", () => {
  it("refuses a null case instead of throwing", () => {
    expect(bad({ ...baseInputs, cases: [null] })).toEqual({
      ok: false,
      codes: ["NOT_A_CLEARANCE_CASE"],
    });
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 7],
    ["a string", "finding.a"],
    ["a boolean", true],
    ["an array", []],
  ])("refuses a %s row instead of throwing", (_label, row) => {
    expect(bad({ cases: [row] }).codes).toContain("NOT_A_CLEARANCE_CASE");
  });

  it("refuses an array hole rather than silently skipping it", () => {
    // A hole is not a case. forEach, map and every all skip holes, so the old
    // code validated clean and then produced a records array with a hole in it.
    const sparse: unknown[] = [];
    sparse.length = 2;
    const result = bad({ cases: sparse });
    expect(result.ok).toBe(false);
    expect(result.codes).toEqual(["BAD_CLEARANCE_CASES", "BAD_CLEARANCE_CASES"]);
  });

  it("refuses a hole beside a genuinely valid case", () => {
    const mixedCases: unknown[] = [caseFor()];
    mixedCases.length = 2;
    expect(bad({ cases: mixedCases }).codes).toEqual(["BAD_CLEARANCE_CASES"]);
  });

  it("refuses missing or non-array cases", () => {
    expect(bad({}).codes).toEqual(["BAD_CLEARANCE_CASES"]);
    expect(bad({ cases: "nope" }).codes).toEqual(["BAD_CLEARANCE_CASES"]);
    expect(bad({ cases: null }).codes).toEqual(["BAD_CLEARANCE_CASES"]);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["an array", []],
    ["a string", "cases"],
    ["a number", 0],
  ])("refuses %s as the whole input", (_label, value) => {
    expect(bad(value).codes).toEqual(["NOT_A_CLEARANCE_MATCH"]);
  });

  it("names the offending index and computes no decisions", () => {
    const result = matchFailureClearances({
      ...baseInputs,
      cases: [caseFor(), null],
    } as unknown as ClearanceMatchInputs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.detail.startsWith("case 1:"))).toBe(true);
    // No records and no approved clearances exist on a refused result at all.
    expect(Object.hasOwn(result, "records")).toBe(false);
    expect(Object.hasOwn(result, "approved")).toBe(false);
  });

  it("refuses a malformed job instead of throwing from candidateDigest", () => {
    // candidateDigest(input.job) ran before anything validated the job.
    expect(bad({ ...baseInputs, job: null }).codes).toContain("NOT_AN_OBJECT");
    expect(bad({ ...baseInputs, job: {} }).codes.length).toBeGreaterThan(0);
  });

  it("refuses a profile that is not an approved profile", () => {
    expect(bad({ ...baseInputs, profile: null }).codes).toContain("NOT_AN_APPROVED_PROFILE");
  });

  it("refuses malformed ordering, evidence and source positions", () => {
    expect(bad({ ...baseInputs, ordering: null }).codes).toContain("MISSING_ORDERING");
    expect(bad({ ...baseInputs, ordering: { ordinal: 9, currentOrdinal: 9 } }).codes).toContain(
      "MISSING_ORDERING",
    );
    expect(bad({ ...baseInputs, evidence: null }).codes).toContain("BAD_EVIDENCE");
    // compareSourcePosition reads Object.keys(sequences) without guarding it.
    expect(bad({ ...baseInputs, currentPosition: null }).codes).toContain("BAD_SOURCE_POSITION");
    expect(bad({ ...baseInputs, evidencePosition: { specRevision: 3 } }).codes).toContain(
      "BAD_SOURCE_POSITION",
    );
    expect(
      bad({ ...baseInputs, evidencePosition: { specRevision: 1.5, sequences: {} } }).codes,
    ).toContain("BAD_SOURCE_POSITION");
  });

  it("refuses undefined as the whole input", () => {
    expect(bad(undefined).codes).toEqual(["NOT_A_CLEARANCE_MATCH"]);
  });

  /**
   * The control that keeps the fix honest: a refusal-everywhere matcher would
   * pass every test above. Two valid cases, decided independently.
   */
  it("still decides an ordinary valid multi-case call", () => {
    const result = matchFailureClearances({
      ...baseInputs,
      cases: [
        caseFor(),
        caseFor({
          identity: { findingId: "finding.b", version: 4 },
          persistedVersion: 5,
          failure: {
            candidateDigest: "b".repeat(64),
            attemptId: "attempt.2",
            failedCheckIds: ["check.contracts"],
            uncoveredAcceptanceIds: ["acc.alpha"],
            excludedSessions: [],
          },
          selection: {
            candidateDigest: "b".repeat(64),
            attemptId: "attempt.2",
            includedSessionIds: bothSessions,
            excludedSessionIds: [],
          },
        }),
      ],
    } as ClearanceMatchInputs);
    if (!result.ok) throw new Error("expected a well-formed match");
    expect(result.records.map((r) => r.findingId)).toEqual(["finding.a", "finding.b"]);
    // Per-failure independence survives: version and selection are still judged
    // one failure at a time.
    expect(codesOf(result, "finding.a")).toEqual([]);
    expect(codesOf(result, "finding.b")).toEqual(["FAILURE_VERSION_CHANGED"]);
    expect(result.approved.map((r) => r.findingId)).toEqual(["finding.a"]);
  });
});
