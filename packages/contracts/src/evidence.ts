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
import { candidateDigest, candidateSnapshotHashes } from "./runnerjob.js";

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

/**
 * Whole-attempt consistency against the job it claims to verify.
 *
 * Note the asymmetry, which is deliberate and easy to get wrong: a `passed`
 * candidate requires EVERY approved check to have passed, but a `failed`
 * candidate may legitimately contain passed checks alongside the failure. Only
 * the first direction is a proof obligation.
 */
export function executionEvidenceProblems(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  approvedCheckIds: readonly string[],
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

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
  for (const id of ids) {
    if (!approvedCheckIds.includes(id)) {
      bad("UNAPPROVED_CHECK", `${id} is not part of the approved profile's checks`);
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
    const proven = evidence.checks.filter((c) => c.result === "passed");
    if (proven.length > 0) {
      bad("PROOF_BEFORE_COMPLETION", `status ${evidence.status} cannot prove a check`);
    }
  }
  if (evidence.status === "passed") {
    const missing = approvedCheckIds.filter(
      (id) => !evidence.checks.some((c) => c.checkId === id && c.result === "passed"),
    );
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

/**
 * Which acceptance criteria this evidence actually covers, and which it does not.
 *
 * Coverage comes only from checks that PASSED. A criterion mapped solely to a
 * failed or not_run check is uncovered, and unmapped criteria stay visible as
 * gaps (R18) rather than being silently treated as satisfied.
 */
export function acceptanceCoverage(
  evidence: ExecutionEvidence,
  allAcceptanceIds: readonly string[],
): { readonly covered: string[]; readonly uncovered: string[] } {
  const covered = new Set<string>();
  for (const check of evidence.checks) {
    if (check.result === "passed") for (const a of check.acceptanceIds) covered.add(a);
  }
  const coveredList = [...covered].toSorted();
  return {
    covered: coveredList,
    uncovered: allAcceptanceIds.filter((a) => !covered.has(a)).toSorted(),
  };
}

/* -------------------------------------------------------------------------- */
/* Freshness: authoritative ordering, not wall-clock                           */
/* -------------------------------------------------------------------------- */

/**
 * The source state a piece of evidence claims to describe.
 *
 * Ordering is by (specRevision, then per-session snapshot sequences). Wall-clock
 * time is deliberately absent: two servers, a retried attempt and an out-of-order
 * event delivery all make timestamps disagree, and docs/VERIFICATION.md already
 * says consumers compare revisions and candidate identities. `createdAt` may be
 * displayed, but must never decide which evidence is current.
 */
export interface SourcePosition {
  readonly specRevision: number;
  /** sessionId -> selected snapshot sequence. */
  readonly sequences: Readonly<Record<string, number>>;
}

export type Currency =
  "current" | "superseded_by_revision" | "superseded_by_source" | "incomparable";

/**
 * Compare evidence's position against the current source position.
 *
 * `incomparable` is a real answer and not a failure: if one side advanced a
 * session while the other advanced a different one, neither dominates, and the
 * honest response is to re-verify rather than to pick a winner. Returning
 * "current" there would let stale evidence clear a newer failure.
 */
export function evidenceCurrency(evidence: SourcePosition, current: SourcePosition): Currency {
  if (evidence.specRevision < current.specRevision) return "superseded_by_revision";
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
  if (behind) return "superseded_by_source";
  if (ahead) return "incomparable";
  return "current";
}

/**
 * Whether a passing result may clear an existing failure.
 *
 * Only evidence that is `current` may. Old evidence never clears newer source or
 * a newer revision (docs/VERIFICATION.md: never clear a current failure using an
 * older pass), and `incomparable` evidence is not a licence either.
 */
export function mayClearFailure(
  evidence: ExecutionEvidence,
  position: SourcePosition,
  current: SourcePosition,
): boolean {
  return evidence.status === "passed" && evidenceCurrency(position, current) === "current";
}
