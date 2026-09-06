import { describe, expect, it } from "vitest";
import {
  acceptanceCoverage,
  checkOutcomeProblems,
  evidenceCurrency,
  executionEvidenceProblems,
  mayClearFailure,
} from "../src/evidence.js";
import type { CheckOutcome, ExecutionEvidence, SourcePosition } from "../src/evidence.js";
import { GOLDEN_APPROVED_CHECK_IDS, GOLDEN_RUNNER_JOB } from "../src/fixtures.js";
import { candidateDigest, candidateSnapshotHashes } from "../src/runnerjob.js";

const job = GOLDEN_RUNNER_JOB;
const approvedChecks = GOLDEN_APPROVED_CHECK_IDS;

const passedCheck = (checkId: string, acceptanceIds: string[] = []): CheckOutcome => ({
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
  checks: [passedCheck("check.typecheck", ["acc.compiles"]), passedCheck("check.contracts")],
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

  it("rejects failed with a zero or null exit", () => {
    for (const exitCode of [0, null]) {
      const problems = checkOutcomeProblems({
        ...passedCheck("c"),
        result: "failed",
        exitCode,
      });
      expect(problems.map((p) => p.code)).toContain("FAILED_WITHOUT_NONZERO_EXIT");
    }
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
    expect(executionEvidenceProblems(base, job, approvedChecks)).toEqual([]);
  });

  it("rejects evidence describing a different candidate", () => {
    expect(
      executionEvidenceProblems(
        { ...base, candidateDigest: "9".repeat(64) },
        job,
        approvedChecks,
      ).map((p) => p.code),
    ).toContain("CANDIDATE_MISMATCH");
  });

  it("rejects evidence produced under a different profile or image", () => {
    expect(
      executionEvidenceProblems(
        { ...base, checkProfileDigest: "9".repeat(64) },
        job,
        approvedChecks,
      ).map((p) => p.code),
    ).toContain("PROFILE_DIGEST_MISMATCH");
    expect(
      executionEvidenceProblems(
        { ...base, executedImageDigest: `sha256:${"9".repeat(64)}` },
        job,
        approvedChecks,
      ).map((p) => p.code),
    ).toContain("IMAGE_MISMATCH");
  });

  it("rejects a snapshot set that is not the candidate's session-ordered selection", () => {
    const swapped = [...base.snapshotHashes].toReversed();
    expect(
      executionEvidenceProblems({ ...base, snapshotHashes: swapped }, job, approvedChecks).map(
        (p) => p.code,
      ),
    ).toContain("SNAPSHOT_SET_MISMATCH");
  });

  it("refuses to let attempt identity collapse into candidate identity", () => {
    // A retry is a new attempt of the same candidate, not a second verification.
    expect(
      executionEvidenceProblems(
        { ...base, attemptId: base.candidateDigest },
        job,
        approvedChecks,
      ).map((p) => p.code),
    ).toContain("ATTEMPT_IDENTITY_COLLAPSED");
  });

  it("rejects a check that the approved profile does not contain", () => {
    const evidence = { ...base, checks: [...base.checks, passedCheck("check.smuggled")] };
    expect(executionEvidenceProblems(evidence, job, approvedChecks).map((p) => p.code)).toContain(
      "UNAPPROVED_CHECK",
    );
  });

  it("rejects the same check reported twice", () => {
    const evidence = { ...base, checks: [...base.checks, passedCheck("check.typecheck")] };
    expect(executionEvidenceProblems(evidence, job, approvedChecks).map((p) => p.code)).toContain(
      "DUPLICATE_CHECK",
    );
  });

  it("rejects a session that is both selected and excluded", () => {
    expect(
      executionEvidenceProblems(
        { ...base, excludedSessions: ["session.api"] },
        job,
        approvedChecks,
      ).map((p) => p.code),
    ).toContain("EXCLUDED_SESSION_INCLUDED");
  });
});

describe("candidate state legality", () => {
  it("refuses to let a queued candidate prove anything", () => {
    const queued: ExecutionEvidence = { ...base, status: "queued" };
    const codes = executionEvidenceProblems(queued, job, approvedChecks).map((p) => p.code);
    expect(codes).toContain("EXECUTION_IN_NON_EXECUTING_STATE");
  });

  it("refuses a proven check while still checking", () => {
    const checking: ExecutionEvidence = { ...base, status: "checking" };
    expect(executionEvidenceProblems(checking, job, approvedChecks).map((p) => p.code)).toContain(
      "PROOF_BEFORE_COMPLETION",
    );
  });

  it("refuses passed unless every approved check passed", () => {
    const partial: ExecutionEvidence = {
      ...base,
      checks: [passedCheck("check.typecheck", ["acc.compiles"])],
    };
    const problems = executionEvidenceProblems(partial, job, approvedChecks);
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
        passedCheck("check.typecheck", ["acc.compiles"]),
        {
          checkId: "check.contracts",
          acceptanceIds: ["acc.alpha"],
          exitCode: 1,
          result: "failed",
          evidenceRef: "log/contracts",
        },
      ],
    };
    expect(executionEvidenceProblems(mixed, job, approvedChecks)).toEqual([]);
  });

  it("refuses failed when nothing actually failed", () => {
    expect(
      executionEvidenceProblems({ ...base, status: "failed" }, job, approvedChecks).map(
        (p) => p.code,
      ),
    ).toContain("FAILED_WITHOUT_A_FAILURE");
  });

  it("refuses execution outcomes in a conflict or setup_required state", () => {
    for (const status of ["conflict", "setup_required", "incomplete", "cancelled"] as const) {
      expect(
        executionEvidenceProblems({ ...base, status }, job, approvedChecks).map((p) => p.code),
        status,
      ).toContain("EXECUTION_IN_NON_EXECUTING_STATE");
    }
  });
});

describe("acceptance coverage", () => {
  it("counts only criteria mapped to checks that passed", () => {
    const evidence: ExecutionEvidence = {
      ...base,
      status: "failed",
      checks: [
        passedCheck("check.typecheck", ["acc.compiles"]),
        {
          checkId: "check.contracts",
          acceptanceIds: ["acc.alpha"],
          exitCode: 1,
          result: "failed",
          evidenceRef: "log/contracts",
        },
      ],
    };
    const coverage = acceptanceCoverage(evidence, ["acc.compiles", "acc.alpha", "acc.unmapped"]);
    expect(coverage.covered).toEqual(["acc.compiles"]);
    expect(coverage.uncovered).toEqual(["acc.alpha", "acc.unmapped"]);
  });

  it("leaves criteria with no mapped check visible as gaps", () => {
    const coverage = acceptanceCoverage({ ...base, checks: [] }, ["acc.only"]);
    expect(coverage.covered).toEqual([]);
    expect(coverage.uncovered).toEqual(["acc.only"]);
  });
});

describe("freshness is ordered by revision and sequence, never by a clock", () => {
  const current: SourcePosition = {
    specRevision: 4,
    sequences: { "session.api": 7, "session.ui": 4 },
  };

  it("calls identical positions current", () => {
    expect(evidenceCurrency({ ...current }, current)).toBe("current");
  });

  it("supersedes evidence from an older revision", () => {
    expect(evidenceCurrency({ ...current, specRevision: 3 }, current)).toBe(
      "superseded_by_revision",
    );
  });

  it("supersedes evidence behind on saved source", () => {
    expect(
      evidenceCurrency(
        { specRevision: 4, sequences: { "session.api": 6, "session.ui": 4 } },
        current,
      ),
    ).toBe("superseded_by_source");
  });

  it("reports divergent positions as incomparable rather than picking a winner", () => {
    // One side advanced session.api, the other session.ui. Neither dominates.
    expect(
      evidenceCurrency(
        { specRevision: 4, sequences: { "session.api": 8, "session.ui": 3 } },
        current,
      ),
    ).toBe("incomparable");
  });

  it("treats a different participant set as incomparable", () => {
    expect(evidenceCurrency({ specRevision: 4, sequences: { "session.api": 7 } }, current)).toBe(
      "incomparable",
    );
  });

  it("treats evidence ahead of the known revision as incomparable, not current", () => {
    expect(evidenceCurrency({ ...current, specRevision: 5 }, current)).toBe("incomparable");
  });

  it("never lets an old pass clear a newer failure", () => {
    const stale: SourcePosition = {
      specRevision: 4,
      sequences: { "session.api": 6, "session.ui": 4 },
    };
    expect(mayClearFailure(base, stale, current)).toBe(false);
    expect(mayClearFailure(base, { ...current }, current)).toBe(true);
  });

  it("never lets a non-passing result clear a failure", () => {
    expect(mayClearFailure({ ...base, status: "failed" }, { ...current }, current)).toBe(false);
    expect(mayClearFailure({ ...base, status: "queued" }, { ...current }, current)).toBe(false);
  });

  it("never lets incomparable evidence clear a failure", () => {
    const divergent: SourcePosition = {
      specRevision: 4,
      sequences: { "session.api": 8, "session.ui": 3 },
    };
    expect(mayClearFailure(base, divergent, current)).toBe(false);
  });
});
