/**
 * PROPOSED execution-evidence checks. Provisional, pending coordinator and owner
 * review. Pure functions only: no runner, no container, no clock, no database.
 *
 * The single idea here is that a LABEL IS NOT EVIDENCE. `status: "passed"` is a
 * string; it proves a check ran only if the attempt's own inputs, states and per
 * check exits are mutually consistent, and only for the exact candidate that was
 * executed. Every function below refuses to upgrade a label into a proof.
 *
 * Nothing here creates a success path. A caller that skips these checks gets no
 * error from this module; that is the server's and the runner's obligation.
 */
import type { BoundaryProblem } from "./boundaries.js";
import type { RunnerJob } from "./runnerjob.js";
import { candidateDigest, candidateSnapshotHashes, checkProfileDigest } from "./runnerjob.js";
import type { CheckProfile } from "./runnerjob.js";

/** protocol.schema.json#/$defs/Candidate.status, reproduced without widening. */
export type CandidateStatus =
  | "queued"
  | "assembling"
  | "conflict"
  | "checking"
  | "passed"
  | "failed"
  | "cancelled"
  | "superseded"
  | "incomplete"
  | "setup_required";

/** States in which no check can have finished, so no check may be proven. */
export const NON_TERMINAL_STATES: readonly CandidateStatus[] = Object.freeze([
  "queued",
  "assembling",
  "checking",
]);

/** States that carry no executed check outcome at all. */
export const NO_EXECUTION_STATES: readonly CandidateStatus[] = Object.freeze([
  "queued",
  "assembling",
  "conflict",
  "cancelled",
  "incomplete",
  "setup_required",
]);

export interface CheckOutcome {
  readonly checkId: string;
  /** Acceptance criteria this check is approved to cover. May be empty. */
  readonly acceptanceIds: readonly string[];
  readonly exitCode: number | null;
  readonly result: "passed" | "failed" | "not_run";
  readonly evidenceRef: string;
}

/**
 * What a runner attempt reports back.
 *
 * `attemptId` is deliberately separate from `candidateDigest`: a retry of the
 * same candidate is a new attempt with the same identity, so evidence identity
 * (what was verified) and retry identity (which execution) never collapse.
 */
export interface ExecutionEvidence {
  readonly candidateDigest: string;
  readonly attemptId: string;
  readonly epochId: string;
  readonly specRevision: number;
  /** Snapshot hashes in candidate (session-ID) order. */
  readonly snapshotHashes: readonly string[];
  readonly checkProfileDigest: string;
  /** The image identity the runner actually executed with. */
  readonly executedImageDigest: string;
  readonly status: CandidateStatus;
  readonly checks: readonly CheckOutcome[];
  /** Sessions deliberately not included, with the reason visible upstream. */
  readonly excludedSessions: readonly string[];
}

/**
 * Per-check consistency.
 *
 * A `passed` check with a nonzero or null exit is the exact shape of a
 * manufactured pass, so it is rejected rather than trusted.
 */
export function checkOutcomeProblems(check: CheckOutcome): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const where = `check ${check.checkId}`;

  if (check.result === "passed" && check.exitCode !== 0) {
    problems.push({
      code: "PASSED_WITHOUT_ZERO_EXIT",
      detail: `${where} claims passed with exit ${String(check.exitCode)}; a pass requires exit 0`,
    });
  }
  if (check.result === "failed" && (check.exitCode === null || check.exitCode === 0)) {
    problems.push({
      code: "FAILED_WITHOUT_NONZERO_EXIT",
      detail: `${where} claims failed with exit ${String(check.exitCode)}; a failure requires a nonzero exit`,
    });
  }
  if (check.result === "not_run" && check.exitCode !== null) {
    problems.push({
      code: "NOT_RUN_WITH_EXIT",
      detail: `${where} claims not_run but reports exit ${String(check.exitCode)}`,
    });
  }
  if (check.result !== "not_run" && check.evidenceRef.length === 0) {
    problems.push({
      code: "MISSING_EVIDENCE_REF",
      detail: `${where} reports a result with no evidence reference`,
    });
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/* The approved check -> acceptance mapping                                    */
/* -------------------------------------------------------------------------- */

/**
 * The authoritative statement of which check proves which acceptance criteria.
 *
 * This is derived FROM the approved profile, so `checkProfileDigest` is computed
 * over the same content that produced the mapping. A caller cannot pair an
 * unrelated mapping object with a matching digest string, which is the whole
 * point: an approved check ID is not authority for whatever acceptance IDs a
 * runner report happens to echo back.
 */
export interface ApprovedCheckMapping {
  readonly checkProfileDigest: string;
  readonly checks: readonly {
    readonly checkId: string;
    readonly acceptanceIds: readonly string[];
  }[];
}

/** Build the authoritative mapping from an approved profile. */
export function approvedMappingFromProfile(profile: CheckProfile): ApprovedCheckMapping {
  return {
    checkProfileDigest: checkProfileDigest(profile),
    checks: profile.commands.map((c) => ({
      checkId: c.checkId,
      acceptanceIds: [...c.acceptanceIds],
    })),
  };
}

/** Every acceptance criterion the approved profile claims to cover. */
export function approvedAcceptanceIds(mapping: ApprovedCheckMapping): string[] {
  return [...new Set(mapping.checks.flatMap((c) => c.acceptanceIds))].toSorted();
}

function approvedFor(mapping: ApprovedCheckMapping, checkId: string): readonly string[] | null {
  return mapping.checks.find((c) => c.checkId === checkId)?.acceptanceIds ?? null;
}

/**
 * Whole-attempt consistency against the job it claims to verify and the
 * approved mapping that says what its checks are allowed to prove.
 *
 * Note the asymmetry, which is deliberate and easy to get wrong: a `passed`
 * candidate requires EVERY approved check to have passed, but a `failed`
 * candidate may legitimately contain passed checks alongside the failure. Only
 * the first direction is a proof obligation.
 */
export function executionEvidenceProblems(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  mapping: ApprovedCheckMapping,
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  // The mapping must describe the profile this job was approved under.
  if (mapping.checkProfileDigest !== job.checkProfileDigest) {
    bad(
      "MAPPING_NOT_FOR_THIS_PROFILE",
      "the supplied acceptance mapping was derived from a different approved profile",
    );
  }

  // Identity: evidence describes exactly one candidate.
  if (evidence.candidateDigest !== candidateDigest(job)) {
    bad("CANDIDATE_MISMATCH", "evidence does not describe this job's candidate identity");
  }
  if (evidence.epochId !== job.epochId)
    bad("EPOCH_MISMATCH", "evidence epoch differs from the job");
  if (evidence.specRevision !== job.specRevision) {
    bad("SPEC_REVISION_MISMATCH", "evidence spec revision differs from the job");
  }
  if (evidence.checkProfileDigest !== job.checkProfileDigest) {
    bad("PROFILE_DIGEST_MISMATCH", "evidence was produced under a different check profile");
  }
  if (evidence.executedImageDigest !== job.runnerImageDigest) {
    bad("IMAGE_MISMATCH", "the executed image differs from the approved resolved image");
  }
  const expected = candidateSnapshotHashes(job);
  if (
    evidence.snapshotHashes.length !== expected.length ||
    evidence.snapshotHashes.some((h, i) => h !== expected[i])
  ) {
    bad(
      "SNAPSHOT_SET_MISMATCH",
      "evidence snapshot hashes differ from the candidate's session-ordered selection",
    );
  }
  if (evidence.attemptId === evidence.candidateDigest) {
    bad(
      "ATTEMPT_IDENTITY_COLLAPSED",
      "attemptId must be distinct from the candidate identity so a retry is not mistaken for a second verification",
    );
  }

  for (const check of evidence.checks) problems.push(...checkOutcomeProblems(check));

  const ids = evidence.checks.map((c) => c.checkId);
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (duplicates.length > 0) {
    bad("DUPLICATE_CHECK", `check reported more than once: ${[...new Set(duplicates)].join(", ")}`);
  }

  for (const check of evidence.checks) {
    const approved = approvedFor(mapping, check.checkId);
    if (approved === null) {
      bad("UNAPPROVED_CHECK", `${check.checkId} is not part of the approved profile's checks`);
      continue;
    }
    // A report may narrow what it claims, never widen it. An acceptance ID that
    // the profile never mapped to THIS check is an invented claim, whether or
    // not it is a real criterion somewhere else in the profile.
    const invented = check.acceptanceIds.filter((a) => !approved.includes(a));
    if (invented.length > 0) {
      bad(
        "ACCEPTANCE_MAPPING_MISMATCH",
        `${check.checkId} reports acceptance ids the approved profile does not map to it: ${invented.join(", ")}`,
      );
    }
  }

  // State legality.
  if (NO_EXECUTION_STATES.includes(evidence.status) && evidence.checks.length > 0) {
    bad(
      "EXECUTION_IN_NON_EXECUTING_STATE",
      `status ${evidence.status} cannot carry executed check outcomes`,
    );
  }
  if (NON_TERMINAL_STATES.includes(evidence.status)) {
    if (evidence.checks.some((c) => c.result === "passed")) {
      bad("PROOF_BEFORE_COMPLETION", `status ${evidence.status} cannot prove a check`);
    }
  }
  if (evidence.status === "passed") {
    const missing = mapping.checks
      .map((c) => c.checkId)
      .filter((id) => !evidence.checks.some((c) => c.checkId === id && c.result === "passed"));
    if (missing.length > 0) {
      bad(
        "PASSED_WITHOUT_FULL_COVERAGE",
        `candidate claims passed but these approved checks did not pass: ${missing.join(", ")}`,
      );
    }
  }
  if (evidence.status === "failed" && !evidence.checks.some((c) => c.result === "failed")) {
    bad("FAILED_WITHOUT_A_FAILURE", "candidate claims failed but no check failed");
  }

  const overlap = evidence.excludedSessions.filter((s) =>
    job.participants.some((p) => p.sessionId === s),
  );
  if (overlap.length > 0) {
    bad(
      "EXCLUDED_SESSION_INCLUDED",
      `sessions are both selected and excluded: ${overlap.join(", ")}`,
    );
  }

  return problems;
}

export type CoverageResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | { readonly ok: true; readonly covered: string[]; readonly uncovered: string[] };

/**
 * Which approved acceptance criteria this evidence actually covers.
 *
 * Coverage is derived from the APPROVED mapping, never from the acceptance IDs
 * a check reported: a runner that echoes an extra ID must not thereby earn
 * coverage for it. The evidence is validated first, so a `passed` label with a
 * nonzero or null exit cannot earn coverage either — the result is a discriminated
 * union precisely so a caller cannot skip that.
 *
 * Only checks that genuinely passed contribute. A failed candidate's legitimate
 * passed check still covers its own approved criteria; its failed check does not.
 * Criteria the profile maps to no passing check stay visible as gaps (R18).
 */
export function acceptanceCoverage(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  mapping: ApprovedCheckMapping,
): CoverageResult {
  const problems = executionEvidenceProblems(evidence, job, mapping);
  if (problems.length > 0) return { ok: false, problems };

  const covered = new Set<string>();
  for (const check of evidence.checks) {
    if (check.result !== "passed" || check.exitCode !== 0) continue;
    for (const a of approvedFor(mapping, check.checkId) ?? []) covered.add(a);
  }
  const all = approvedAcceptanceIds(mapping);
  return {
    ok: true,
    covered: [...covered].toSorted(),
    uncovered: all.filter((a) => !covered.has(a)),
  };
}

/* -------------------------------------------------------------------------- */
/* Source position: a LOW-LEVEL PARTIAL relation, not a clearing decision       */
/* -------------------------------------------------------------------------- */

/**
 * The source state a piece of evidence claims to describe.
 *
 * Ordering is by (specRevision, then per-session snapshot sequences). Wall-clock
 * time is deliberately absent: two servers, a retried attempt and out-of-order
 * event delivery all make timestamps disagree.
 */
export interface SourcePosition {
  readonly specRevision: number;
  /** sessionId -> selected snapshot sequence. */
  readonly sequences: Readonly<Record<string, number>>;
}

export type SourcePositionRelation = "same" | "behind_revision" | "behind_source" | "incomparable";

/**
 * Compare two source positions. PARTIAL ON PURPOSE.
 *
 * `same` means only that the spec revision and every per-session sequence match.
 * It says NOTHING about epoch, check profile, runner image, policy version,
 * excluded participants or whether the evidence is internally consistent — two
 * attempts can share a source position and verify different things. Never use
 * this alone to decide whether evidence is current or may clear a failure; use
 * `decideFailureClearing`, or in packages/analysis the broader
 * `evidenceCurrency`/`verificationEligibility` safeguards, which are more
 * complete than this relation and must not be replaced by it.
 */
export function compareSourcePosition(
  evidence: SourcePosition,
  current: SourcePosition,
): SourcePositionRelation {
  if (evidence.specRevision < current.specRevision) return "behind_revision";
  if (evidence.specRevision > current.specRevision) return "incomparable";

  const sessions = new Set([...Object.keys(evidence.sequences), ...Object.keys(current.sequences)]);
  let behind = false;
  let ahead = false;
  for (const s of sessions) {
    const e = evidence.sequences[s];
    const c = current.sequences[s];
    if (e === undefined || c === undefined) return "incomparable";
    if (e < c) behind = true;
    if (e > c) ahead = true;
  }
  if (behind && ahead) return "incomparable";
  if (behind) return "behind_source";
  if (ahead) return "incomparable";
  return "same";
}

/* -------------------------------------------------------------------------- */
/* Clearing an existing failure                                                */
/* -------------------------------------------------------------------------- */

/** The failure a new pass would have to displace. */
export interface ExistingFailure {
  readonly candidateDigest: string;
  readonly attemptId: string;
  /** Checks that failed and must be re-proven. */
  readonly failedCheckIds: readonly string[];
  /** Acceptance criteria the failure left uncovered. */
  readonly uncoveredAcceptanceIds: readonly string[];
  /** Participants excluded from the failing candidate. */
  readonly excludedSessions: readonly string[];
}

/**
 * Server-assigned ordering. NOT a clock.
 *
 * Two attempts of the same candidate share a source position and a spec
 * revision, so position comparison cannot order them. The server assigns each
 * attempt a monotonic ordinal and knows which ordinal is current; a delayed
 * older attempt therefore cannot present itself as the latest word.
 */
export interface AttemptOrdering {
  readonly attemptId: string;
  readonly ordinal: number;
  /** The ordinal the server currently regards as authoritative. */
  readonly currentOrdinal: number;
}

export interface ClearingInputs {
  readonly evidence: ExecutionEvidence;
  /** The CURRENT job. Carries epoch, profile, image and policy identity. */
  readonly job: RunnerJob;
  readonly mapping: ApprovedCheckMapping;
  readonly existingFailure: ExistingFailure;
  readonly ordering: AttemptOrdering;
  readonly evidencePosition: SourcePosition;
  readonly currentPosition: SourcePosition;
}

export interface ClearingDecision {
  readonly cleared: boolean;
  /** Every reason it may not clear, so the gap is visible rather than implicit. */
  readonly reasons: readonly BoundaryProblem[];
}

/**
 * Decide whether a passing attempt may clear an existing failure.
 *
 * Every one of these is required, and a missing fact yields a non-clearing
 * decision with a visible reason rather than an optimistic default:
 *
 *  - the evidence is internally consistent and matches the current job
 *    (which is what carries epoch, profile, image and policy identity, so those
 *    changing is caught even when the source position is identical);
 *  - it actually passed;
 *  - it is the current attempt by server-assigned ordinal, not a delayed older
 *    one sharing the same revision and sequences;
 *  - its source position matches the current source;
 *  - it re-proves every check the failure recorded; and
 *  - it covers at least what the failure left uncovered, and excludes no
 *    participant the failure had included — a narrower run cannot clear a wider
 *    failure.
 *
 * This decides current-evidence bookkeeping only. It does not attest that the
 * approved image ran or that the runner was honest; execution provenance is
 * upstream and is NOT implemented (see the report's pending gates).
 */
export function decideFailureClearing(input: ClearingInputs): ClearingDecision {
  const reasons: BoundaryProblem[] = [];
  const { evidence, job, mapping, existingFailure, ordering } = input;

  const problems = executionEvidenceProblems(evidence, job, mapping);
  if (problems.length > 0) {
    reasons.push({
      code: "EVIDENCE_INCONSISTENT",
      detail: `evidence failed validation: ${problems.map((p) => p.code).join(", ")}`,
    });
  }
  if (evidence.status !== "passed") {
    reasons.push({ code: "NOT_A_PASS", detail: `status is ${evidence.status}` });
  }
  if (evidence.candidateDigest !== candidateDigest(job)) {
    reasons.push({
      code: "NOT_THE_CURRENT_CANDIDATE",
      detail: "evidence does not describe the current candidate identity",
    });
  }
  if (ordering.attemptId !== evidence.attemptId) {
    reasons.push({
      code: "ORDERING_NOT_FOR_THIS_ATTEMPT",
      detail: "the supplied ordering describes a different attempt",
    });
  }
  if (!Number.isSafeInteger(ordering.ordinal) || !Number.isSafeInteger(ordering.currentOrdinal)) {
    reasons.push({ code: "MISSING_ORDERING", detail: "attempt ordinals must be safe integers" });
  } else if (ordering.ordinal !== ordering.currentOrdinal) {
    reasons.push({
      code: "STALE_ATTEMPT",
      detail: `attempt ordinal ${String(ordering.ordinal)} is not the current ordinal ${String(ordering.currentOrdinal)}`,
    });
  }

  const relation = compareSourcePosition(input.evidencePosition, input.currentPosition);
  if (relation !== "same") {
    reasons.push({ code: "SOURCE_MOVED", detail: `source position is ${relation}` });
  }

  const reProven = new Set(
    evidence.checks.filter((c) => c.result === "passed" && c.exitCode === 0).map((c) => c.checkId),
  );
  const stillUnproven = existingFailure.failedCheckIds.filter((id) => !reProven.has(id));
  if (stillUnproven.length > 0) {
    reasons.push({
      code: "FAILED_CHECKS_NOT_REPROVEN",
      detail: `the failure's checks were not re-proven: ${stillUnproven.join(", ")}`,
    });
  }

  const coverage = acceptanceCoverage(evidence, job, mapping);
  if (!coverage.ok) {
    reasons.push({
      code: "COVERAGE_UNAVAILABLE",
      detail: "coverage could not be computed from invalid evidence",
    });
  } else {
    const missing = existingFailure.uncoveredAcceptanceIds.filter(
      (a) => !coverage.covered.includes(a),
    );
    if (missing.length > 0) {
      reasons.push({
        code: "COVERAGE_TOO_NARROW",
        detail: `does not cover what the failure left uncovered: ${missing.join(", ")}`,
      });
    }
  }

  const newlyExcluded = evidence.excludedSessions.filter(
    (s) => !existingFailure.excludedSessions.includes(s),
  );
  if (newlyExcluded.length > 0) {
    reasons.push({
      code: "PARTICIPANTS_DROPPED",
      detail: `excludes participants the failing candidate included: ${newlyExcluded.join(", ")}`,
    });
  }

  return { cleared: reasons.length === 0, reasons };
}
