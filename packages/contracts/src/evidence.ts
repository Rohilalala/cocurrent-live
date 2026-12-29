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

/**
 * Status classification, per the coordinator's evidence adoption decision v1.
 *
 * These are DERIVED groupings over the existing wire enum. No public status or
 * result enum is added, and none of these names appear on the wire.
 *
 * The distinction that matters is CONSISTENCY versus ELIGIBILITY. A record can
 * be perfectly self-consistent and still earn nothing: a `superseded` candidate
 * carrying honest passing observations is exactly that, and the previous
 * implementation validated it clean and handed back full coverage. Absence of a
 * contradiction is not evidence eligibility, so coverage gates authority itself
 * rather than relying on some later function to refuse.
 */

/**
 * Nothing has executed yet. `not_run` rows with null exits may be represented,
 * and an empty list is equally valid; a completed row may not appear. A not_run
 * row is not execution.
 */
export const PRE_EXECUTION_STATES: readonly CandidateStatus[] = Object.freeze([
  "queued",
  "assembling",
  "conflict",
  "setup_required",
]);

/**
 * Observations may exist and remain available historically, but they cannot
 * earn current verification or clear a failure. `checking` has not finished;
 * `cancelled` and `superseded` are terminal but not authoritative for the
 * current source.
 */
export const NON_AUTHORITATIVE_STATES: readonly CandidateStatus[] = Object.freeze([
  "checking",
  "cancelled",
  "superseded",
]);

/**
 * Required coverage or participants are missing. Real observations from the
 * subset the approved profile allowed to run may be retained, and they may
 * expose failures, but they stay coverage-limited and non-clearing. A missing
 * participant leaves its check `not_run`; a two-participant check must never be
 * run with one participant while claiming full coverage.
 */
export const COVERAGE_LIMITED_STATES: readonly CandidateStatus[] = Object.freeze(["incomplete"]);

/** A completed candidate over the full selection. */
export const AUTHORITATIVE_STATES: readonly CandidateStatus[] = Object.freeze(["passed", "failed"]);

/** How much authority a record grants over CURRENT verification. */
export type CoverageAuthority = "current" | "limited" | "none";

/**
 * Authority implied by the STATUS ALONE.
 *
 * This is a status classification, NOT whole-evidence eligibility. A record can
 * carry an authoritative status and still be ineligible — a `failed` candidate
 * that excluded an expected participant is the case that matters, because the
 * `failed` label says a check failed, not that the selection was complete. Use
 * `evidenceAuthority` for a decision about a specific record.
 */
export function coverageAuthority(status: CandidateStatus): CoverageAuthority {
  if (AUTHORITATIVE_STATES.includes(status)) return "current";
  if (COVERAGE_LIMITED_STATES.includes(status)) return "limited";
  return "none";
}

/**
 * Why execution ended without an exit status.
 *
 * Internal metadata, deliberately minimal: it exists only to separate a check
 * that STARTED and was interrupted from one that never started. Both report a
 * null exit, and without this they are indistinguishable. No exit code is
 * invented for either — fabricating 137 for a kill would assert an observation
 * the runner never made.
 *
 * This adds no public enum and no wire field, and it is not provenance: it
 * records what the runner reported, and attests nothing about what ran.
 */
export interface CheckTermination {
  readonly kind: "timeout" | "killed" | "interrupted";
  /** Bounded description of what the runner observed. Not provenance. */
  readonly detail: string;
}

/** The only accepted termination kinds. Validated at runtime, not by the type. */
export const TERMINATION_KINDS: readonly CheckTermination["kind"][] = Object.freeze([
  "timeout",
  "killed",
  "interrupted",
]);

/** Maximum `detail` size, in UTF-8 bytes. Bounded so a report cannot carry a log. */
export const MAX_TERMINATION_DETAIL_BYTES = 1024;

/** The only accepted per-check results. Validated at runtime, not by the type. */
export const CHECK_RESULTS: readonly CheckOutcome["result"][] = Object.freeze([
  "passed",
  "failed",
  "not_run",
]);

const TERMINATION_KEYS: readonly string[] = Object.freeze(["kind", "detail"]);
const CHECK_OUTCOME_KEYS: readonly string[] = Object.freeze([
  "checkId",
  "acceptanceIds",
  "exitCode",
  "result",
  "termination",
  "evidenceRef",
]);

const utf8 = new TextEncoder();

export interface CheckOutcome {
  readonly checkId: string;
  /** Acceptance criteria this check is approved to cover. May be empty. */
  readonly acceptanceIds: readonly string[];
  readonly exitCode: number | null;
  readonly result: "passed" | "failed" | "not_run";
  /**
   * Present only on a `failed` row with a null exit: execution started and was
   * interrupted, killed or timed out before an exit status existed. Absent on a
   * `not_run` row, which never started.
   */
  readonly termination?: CheckTermination;
  /** A caller-supplied pointer to logs. A pointer, never provenance. */
  readonly evidenceRef: string;
}

/**
 * Runtime shape validation for a termination record.
 *
 * A TypeScript annotation checks nothing at runtime, and this object crosses a
 * serialization boundary from the runner. Without this, `termination: null`,
 * `{}`, `{kind:'banana'}` and a 100KB `detail` were all accepted, which meant a
 * failed row with a null exit could satisfy the "started and was interrupted"
 * rule while recording nothing at all.
 */
function terminationProblems(value: unknown, where: string): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [
      {
        code: "BAD_TERMINATION",
        detail: `${where} termination must be a record, not ${value === null ? "null" : typeof value}`,
      },
    ];
  }
  const t = value as Record<string, unknown>;

  const extra = Object.keys(t).filter((k) => !TERMINATION_KEYS.includes(k));
  if (extra.length > 0) {
    bad("BAD_TERMINATION", `${where} termination carries unknown fields: ${extra.join(", ")}`);
  }
  if (typeof t.kind !== "string" || !TERMINATION_KINDS.includes(t.kind as never)) {
    bad(
      "BAD_TERMINATION_KIND",
      `${where} termination kind must be one of ${TERMINATION_KINDS.join(", ")}`,
    );
  }
  if (typeof t.detail !== "string") {
    bad("BAD_TERMINATION_DETAIL", `${where} termination detail must be a string`);
  } else if (t.detail.length === 0) {
    bad("BAD_TERMINATION_DETAIL", `${where} termination detail must not be empty`);
  } else if (!t.detail.isWellFormed()) {
    // A lone surrogate has no UTF-8 encoding and would not survive a round trip.
    bad("BAD_TERMINATION_DETAIL", `${where} termination detail contains an unpaired surrogate`);
  } else {
    const bytes = utf8.encode(t.detail).length;
    if (bytes > MAX_TERMINATION_DETAIL_BYTES) {
      bad(
        "BAD_TERMINATION_DETAIL",
        `${where} termination detail is ${String(bytes)} UTF-8 bytes, over the ${String(MAX_TERMINATION_DETAIL_BYTES)}-byte bound`,
      );
    }
  }
  return problems;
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
  /** Saved files the run did not look at: how many, and the first of them by name. */
  readonly leftOut?: { readonly paths: readonly string[]; readonly count: number };
}

/** True for a row that reports a completed execution. */
function isCompleted(check: CheckOutcome): boolean {
  return check.result === "passed" || check.result === "failed";
}

/**
 * Per-check consistency of shape, result, exit status and termination metadata.
 *
 * Accepts `unknown` deliberately. This row arrives from a runner across a
 * serialization boundary, so its shape is established here rather than assumed
 * from a TypeScript annotation; a malformed row must produce typed problems, not
 * an accidental pass and not an incidental TypeError.
 *
 * A `passed` check with a nonzero or null exit is the exact shape of a
 * manufactured pass, so it is rejected. A `failed` check may carry a null exit
 * ONLY when execution started and was interrupted, killed or timed out, and it
 * must then say so with a valid termination record — a null exit is not proof
 * that a semantic assertion failed, merely that no exit status was observed.
 *
 * This is boundary validation, not provenance: nothing here attests that the
 * reported execution occurred.
 */
export function checkOutcomeProblems(value: unknown): BoundaryProblem[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [
      {
        code: "BAD_CHECK_OUTCOME",
        detail: `check outcome must be a record, not ${value === null ? "null" : typeof value}`,
      },
    ];
  }
  const raw = value as Record<string, unknown>;
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  const extra = Object.keys(raw).filter((k) => !CHECK_OUTCOME_KEYS.includes(k));
  if (extra.length > 0) {
    bad("BAD_CHECK_OUTCOME", `check outcome carries unknown fields: ${extra.join(", ")}`);
  }

  const checkId = typeof raw.checkId === "string" ? raw.checkId : null;
  if (checkId === null || checkId.length === 0) {
    bad("BAD_CHECK_ID", "checkId must be a non-empty string");
  }
  const where = `check ${checkId ?? "<unknown>"}`;

  if (
    !Array.isArray(raw.acceptanceIds) ||
    raw.acceptanceIds.some((a) => typeof a !== "string" || a.length === 0)
  ) {
    bad("BAD_ACCEPTANCE_IDS", `${where} acceptanceIds must be an array of non-empty strings`);
  }
  if (typeof raw.evidenceRef !== "string") {
    bad("BAD_EVIDENCE_REF", `${where} evidenceRef must be a string`);
  }

  // No coercion: a boolean, a string or a fractional value is not an exit code.
  const exitCode = raw.exitCode;
  const exitValid =
    exitCode === null ||
    (typeof exitCode === "number" && Number.isSafeInteger(exitCode) && exitCode >= 0);
  if (!exitValid) {
    bad(
      "BAD_EXIT_CODE",
      `${where} exitCode must be null or a non-negative safe integer, not ${JSON.stringify(exitCode) ?? typeof exitCode}`,
    );
  }

  const result = raw.result;
  const resultValid = typeof result === "string" && CHECK_RESULTS.includes(result as never);
  if (!resultValid) {
    bad("BAD_RESULT", `${where} result must be one of ${CHECK_RESULTS.join(", ")}`);
  }

  const hasTermination = Object.hasOwn(raw, "termination") && raw.termination !== undefined;
  if (hasTermination) problems.push(...terminationProblems(raw.termination, where));

  // Semantic rules only make sense once the shape holds.
  if (!resultValid || !exitValid) return problems;
  const terminationOk =
    hasTermination && problems.every((p) => !p.code.startsWith("BAD_TERMINATION"));

  if (result === "passed") {
    if (exitCode !== 0) {
      bad(
        "PASSED_WITHOUT_ZERO_EXIT",
        `${where} claims passed with exit ${String(exitCode)}; a pass requires an actual exit 0`,
      );
    }
    if (hasTermination) {
      bad("PASSED_WITH_TERMINATION", `${where} claims passed but reports abnormal termination`);
    }
  }

  if (result === "failed") {
    if (exitCode === null) {
      if (!hasTermination) {
        bad(
          "FAILED_NULL_WITHOUT_TERMINATION",
          `${where} reports failed with no exit status and no termination record; a check that never started is not_run`,
        );
      } else if (!terminationOk) {
        bad(
          "FAILED_NULL_WITHOUT_TERMINATION",
          `${where} reports failed with no exit status and an invalid termination record`,
        );
      }
    } else if (exitCode === 0) {
      bad("FAILED_WITH_ZERO_EXIT", `${where} claims failed with exit 0`);
    } else if (hasTermination) {
      bad(
        "FAILED_EXIT_WITH_TERMINATION",
        `${where} reports both an exit status and abnormal termination`,
      );
    }
  }

  if (result === "not_run") {
    if (exitCode !== null) {
      bad("NOT_RUN_WITH_EXIT", `${where} claims not_run but reports exit ${String(exitCode)}`);
    }
    if (hasTermination) {
      bad(
        "NOT_RUN_WITH_TERMINATION",
        `${where} claims not_run but reports termination; a check that never started cannot have been interrupted`,
      );
    }
  }

  if ((result === "passed" || result === "failed") && raw.evidenceRef === "") {
    bad("MISSING_EVIDENCE_REF", `${where} reports a completed result with no evidence reference`);
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/* The approved check -> acceptance mapping                                    */
/* -------------------------------------------------------------------------- */

/**
 * Which check proves which acceptance criteria, derived from a profile.
 *
 * This is a DERIVATION HELPER, not an authority. An earlier revision let callers
 * pass one of these to the consuming functions and checked only that its
 * `checkProfileDigest` string matched the job. That was not enforcement: the
 * caller supplied both the content and the string, so cloning a genuine mapping,
 * rewriting its acceptanceIds and leaving the digest untouched produced coverage
 * for an invented criterion. The consuming APIs now take the approved
 * `CheckProfile` itself and recompute its digest, so altered content cannot keep
 * the old digest.
 */
export interface ApprovedCheckMapping {
  readonly checkProfileDigest: string;
  readonly checks: readonly {
    readonly checkId: string;
    readonly acceptanceIds: readonly string[];
  }[];
}

/** Derive the mapping from an approved profile. Convenience for display and tests. */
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
export function approvedAcceptanceIds(profile: CheckProfile): string[] {
  return [...new Set(profile.commands.flatMap((c) => c.acceptanceIds))].toSorted();
}

function approvedFor(profile: CheckProfile, checkId: string): readonly string[] | null {
  return profile.commands.find((c) => c.checkId === checkId)?.acceptanceIds ?? null;
}

/**
 * Runtime shape check for an approved profile.
 *
 * The profile crosses a serialization boundary between approval storage and
 * this code, so its shape is re-established here rather than assumed from a
 * TypeScript annotation. This also refuses an old-style raw
 * `ApprovedCheckMapping`, which has `checks`/`checkProfileDigest` instead of
 * `commands`, so a caller that was passing one gets a clear failure rather than
 * a silently permissive result.
 */
export function approvedProfileProblems(value: unknown): BoundaryProblem[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ code: "NOT_AN_APPROVED_PROFILE", detail: "approved profile must be an object" }];
  }
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.commands)) {
    return [
      {
        code: "NOT_AN_APPROVED_PROFILE",
        detail:
          "approved profile must carry `commands`; a bare check->acceptance mapping is a derived value, not the authority",
      },
    ];
  }
  const problems: BoundaryProblem[] = [];
  for (const raw of v.commands) {
    if (typeof raw !== "object" || raw === null) {
      problems.push({ code: "BAD_PROFILE_COMMAND", detail: "each command must be an object" });
      continue;
    }
    const c = raw as Record<string, unknown>;
    if (typeof c.checkId !== "string" || c.checkId.length === 0) {
      problems.push({ code: "BAD_PROFILE_COMMAND", detail: "command checkId must be a string" });
    }
    if (!Array.isArray(c.acceptanceIds) || c.acceptanceIds.some((a) => typeof a !== "string")) {
      problems.push({
        code: "BAD_PROFILE_COMMAND",
        detail: `acceptanceIds for ${String(c.checkId)} must be an array of strings`,
      });
    }
  }
  return problems;
}

/**
 * Whole-attempt consistency against the job it claims to verify and the
 * APPROVED PROFILE that says what its checks are allowed to prove.
 *
 * `profile` must come from server approval storage. Hashing a participant-supplied
 * document does not approve it, and this function cannot tell the difference — it
 * only proves the profile it was given is the one the job was approved under.
 *
 * Note the asymmetry, which is deliberate and easy to get wrong: a `passed`
 * candidate requires EVERY approved check to have passed, but a `failed`
 * candidate may legitimately contain passed checks alongside the failure. Only
 * the first direction is a proof obligation.
 */
export function executionEvidenceProblems(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  profile: CheckProfile,
): BoundaryProblem[] {
  const shape = approvedProfileProblems(profile);
  if (shape.length > 0) return shape;

  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  // Recomputed from the profile's own content, so altered content cannot retain
  // the job's digest.
  if (checkProfileDigest(profile) !== job.checkProfileDigest) {
    bad(
      "PROFILE_NOT_FOR_THIS_JOB",
      "the supplied approved profile does not hash to this job's checkProfileDigest",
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

  // Narrow a separate binding: Array.isArray on a readonly field widens its
  // element type to any, which would silently disable checking below.
  const rawChecks: unknown = evidence.checks;
  if (!Array.isArray(rawChecks)) {
    bad("BAD_CHECKS", "checks must be an array");
    return problems;
  }
  const rowProblems = evidence.checks.flatMap((check) => checkOutcomeProblems(check));
  problems.push(...rowProblems);
  if (rowProblems.length > 0) {
    // Status rules read result and exitCode. Evaluating them over rows that
    // failed shape validation would report conclusions drawn from garbage.
    return problems;
  }

  const ids = evidence.checks.map((c) => c.checkId);
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (duplicates.length > 0) {
    bad("DUPLICATE_CHECK", `check reported more than once: ${[...new Set(duplicates)].join(", ")}`);
  }

  for (const check of evidence.checks) {
    const approved = approvedFor(profile, check.checkId);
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

  // State legality, per the coordinator's evidence adoption decision v1.
  if (PRE_EXECUTION_STATES.includes(evidence.status)) {
    // not_run rows with null exits may be represented; an empty list is equally
    // valid. A completed row may not appear, because nothing has executed.
    const completed = evidence.checks.filter(isCompleted).map((c) => c.checkId);
    if (completed.length > 0) {
      bad(
        "COMPLETED_CHECK_BEFORE_EXECUTION",
        `status ${evidence.status} is pre-execution and cannot carry completed checks: ${completed.join(", ")}`,
      );
    }
  }

  if (evidence.status === "passed") {
    const missing = profile.commands
      .map((c) => c.checkId)
      .filter(
        (id) =>
          !evidence.checks.some(
            (c) => c.checkId === id && c.result === "passed" && c.exitCode === 0,
          ),
      );
    if (missing.length > 0) {
      bad(
        "PASSED_WITHOUT_FULL_COVERAGE",
        `candidate claims passed but these approved checks did not pass with exit 0: ${missing.join(", ")}`,
      );
    }
    if (evidence.excludedSessions.length > 0) {
      // A complete pass may not hide an excluded expected participant; that
      // candidate is incomplete, and calling it passed claims coverage it never
      // had.
      bad(
        "PASSED_WITH_EXCLUDED_PARTICIPANTS",
        `a complete pass cannot exclude expected participants: ${[...evidence.excludedSessions].join(", ")}; such a candidate is incomplete`,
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
  | {
      readonly ok: true;
      /**
       * How much authority this record has over CURRENT verification:
       * `current` for a completed candidate over the full selection, `limited`
       * for a coverage-limited one, `none` for pre-execution or
       * non-authoritative records.
       */
      readonly authority: CoverageAuthority;
      /** Why authority is not `current`. Empty string when it is. */
      readonly authorityReason: string;
      /**
       * `profile` means covered/uncovered are relative to the criteria this
       * profile maps. `project` means an authoritative universe was supplied.
       */
      readonly scope: "profile" | "project";
      /**
       * AUTHORITATIVE COVERAGE ONLY. Empty unless `authority` is `current`.
       * A criterion appears here only when a completed, full-selection
       * candidate proved it.
       */
      readonly covered: string[];
      /**
       * Mapped criteria whose check passed, regardless of authority.
       * OBSERVATIONS, NOT VERIFICATION: for a `limited` or `none` record these
       * are real but non-authoritative, and must never be presented as coverage.
       * Failures are not summarised here; they remain in `evidence.checks`.
       */
      readonly observedPassedAcceptanceIds: string[];
      /**
       * Computed from AUTHORITATIVE `covered`, so a criterion that only has a
       * non-authoritative observation still appears here as unverified rather
       * than being hidden by it.
       */
      readonly uncovered: string[];
      /**
       * Criteria in the supplied universe that the profile maps to NO check at
       * all: manual or unverified gaps. Always empty in `profile` scope, because
       * a profile cannot know what it fails to mention.
       */
      readonly unmapped: string[];
    };

/**
 * Authority of a SPECIFIC RECORD, combining its status with what it observed.
 *
 * A `failed` label proves that a check failed; it proves nothing about whether
 * the selection was complete. A failed candidate that excluded an expected
 * participant therefore yields `limited`, exactly as `incomplete` does: its
 * observations are real and are preserved separately, but they are not current
 * project verification and cannot clear a failure. `passed` with exclusions
 * never reaches this function, because it is refused as inconsistent.
 *
 * Completeness beyond the declared exclusions is NOT inferred here. Whether a
 * participant was expected at all is a server selection and provenance fact; an
 * empty `excludedSessions` is a claim by the record, not proof, and this
 * function does not invent a universe to check it against.
 */
export function evidenceAuthority(evidence: ExecutionEvidence): CoverageAuthority {
  const byStatus = coverageAuthority(evidence.status);
  if (byStatus === "current" && evidence.excludedSessions.length > 0) return "limited";
  return byStatus;
}

function authorityReasonFor(evidence: ExecutionEvidence): string {
  const status = evidence.status;
  if (coverageAuthority(status) === "current" && evidence.excludedSessions.length > 0) {
    return `status ${status} excluded expected participants (${[...evidence.excludedSessions].join(", ")}), so its observations are not current project verification`;
  }
  return statusAuthorityReason(status);
}

function statusAuthorityReason(status: CandidateStatus): string {
  if (PRE_EXECUTION_STATES.includes(status)) {
    return `status ${status} is pre-execution; nothing has run`;
  }
  if (NON_AUTHORITATIVE_STATES.includes(status)) {
    return `status ${status} cannot earn current verification; its observations are historical`;
  }
  if (COVERAGE_LIMITED_STATES.includes(status)) {
    return `status ${status} covered a strict subset of the expected participants or checks`;
  }
  return "";
}

/**
 * Which approved acceptance criteria this evidence covers, and with what
 * authority.
 *
 * COVERED MEANS AUTHORITATIVE COVERAGE ONLY (coordinator refinement to the
 * evidence adoption decision v1). A `limited` or `none` record reports
 * `covered: []`, and its real passing observations appear separately in
 * `observedPassedAcceptanceIds`. `uncovered` is computed from authoritative
 * `covered`, so a criterion backed only by a non-authoritative observation is
 * still reported unverified instead of being hidden by that observation.
 *
 * An earlier revision returned the subset successes as `covered` for
 * `incomplete`, on the argument that discarding them would lose the failures
 * they sat beside. That argument was wrong: failures live in `evidence.checks`
 * and were never at risk. The discriminated output is what lets a caller tell an
 * observation from a verification.
 *
 * Coverage comes from the APPROVED PROFILE, never from the acceptance IDs a
 * check reported, and only from checks that genuinely passed with exit 0. The
 * evidence is validated first, so a `passed` label with a nonzero or null exit
 * earns nothing; the result is a discriminated union precisely so a caller
 * cannot skip that.
 *
 * SCOPE. Without `allRequiredAcceptanceIds` this is PROFILE-SCOPED: an empty
 * `uncovered` means only that every criterion the profile mentions was covered.
 * It does NOT mean the project has no uncovered criteria, because the approved
 * graph may require criteria this profile never maps (R18). Pass the
 * authoritative universe to get a project-scoped answer with those gaps visible
 * in `unmapped`; otherwise keep that broader check upstream.
 */
export function acceptanceCoverage(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  profile: CheckProfile,
  allRequiredAcceptanceIds?: readonly string[],
): CoverageResult {
  const problems = executionEvidenceProblems(evidence, job, profile);
  if (problems.length > 0) return { ok: false, problems };

  const authority = evidenceAuthority(evidence);
  const authorityReason = authorityReasonFor(evidence);

  const observed = new Set<string>();
  for (const check of evidence.checks) {
    if (check.result !== "passed" || check.exitCode !== 0) continue;
    for (const a of approvedFor(profile, check.checkId) ?? []) observed.add(a);
  }
  const observedList = [...observed].toSorted();
  // Only an authoritative record converts observation into coverage.
  const coveredList = authority === "current" ? observedList : [];
  const covered = new Set(coveredList);

  const mapped = approvedAcceptanceIds(profile);

  if (allRequiredAcceptanceIds === undefined) {
    return {
      ok: true,
      authority,
      authorityReason,
      scope: "profile",
      covered: coveredList,
      observedPassedAcceptanceIds: observedList,
      uncovered: mapped.filter((a) => !covered.has(a)),
      unmapped: [],
    };
  }
  const universe = [...new Set(allRequiredAcceptanceIds)].toSorted();
  return {
    ok: true,
    authority,
    authorityReason,
    scope: "project",
    covered: coveredList,
    observedPassedAcceptanceIds: observedList,
    uncovered: universe.filter((a) => !covered.has(a)),
    unmapped: universe.filter((a) => !mapped.includes(a)),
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
 * The failing candidate's ACTUAL resolved participant selection, read back from
 * trusted server storage and bound to the failure by candidate digest.
 *
 * This exists because comparing `excludedSessions` arrays proves nothing about
 * the universe. A candidate can legitimately carry `excludedSessions: []` while
 * simply selecting fewer participants, so a two-participant failure could be
 * "cleared" by a one-participant pass with both exclusion arrays empty. Only the
 * included identities establish containment.
 *
 * Session identities are compared, NOT snapshot hashes: a repaired source is
 * expected to produce different hashes, and requiring equality would make it
 * impossible for any fix to clear anything.
 */
export interface ResolvedFailureSelection {
  /** Must equal the ExistingFailure's candidateDigest, or the pair is unbound. */
  readonly candidateDigest: string;
  /**
   * Must equal the ExistingFailure's attemptId.
   *
   * A retry of the same candidate produces the SAME candidateDigest, so the
   * digest alone cannot tell two attempts apart. Without this field a selection
   * resolved for one attempt would silently authorize a decision about another.
   */
  readonly attemptId: string;
  readonly includedSessionIds: readonly string[];
  readonly excludedSessionIds: readonly string[];
}

/**
 * Server-assigned ordering. NOT a clock.
 *
 * Two attempts of the same candidate share a source position and a spec
 * revision, so position comparison cannot order them. Ordinals are allocated by
 * the server in the attempt-creation transaction, before dispatch, and are
 * monotonic within a project. A runner-supplied ordinal is not authority. On
 * result application the server resolves the persisted attempt, the current
 * ordinal and the failure data atomically, so a stale read cannot clear a newer
 * observation; that persistence is later server work, and only the pure inputs
 * are defined here.
 */
/** Server-assigned ordinals are positive: 0 and negatives are missing values. */
export function isOrdinal(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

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
  /** The approved profile, from server approval storage. */
  readonly profile: CheckProfile;
  readonly existingFailure: ExistingFailure;
  /** Resolved from trusted storage; absence is a gap, never an empty set. */
  readonly failureSelection: ResolvedFailureSelection | null;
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
 *    (which carries epoch, profile, image and policy identity, so those changing
 *    is caught even when the source position is identical);
 *  - it actually passed;
 *  - it is the current attempt by server-assigned ordinal, not a delayed older
 *    one sharing the same revision and sequences;
 *  - its source position matches the current source;
 *  - it re-proves every check the failure recorded;
 *  - it covers at least what the failure left uncovered; and
 *  - its participant selection CONTAINS the failing candidate's resolved
 *    selection. A superset is fine; dropping a participant is not.
 *
 * This decides current-evidence bookkeeping only. It does not attest that the
 * approved image ran or that the runner was honest; execution provenance is
 * upstream and is NOT implemented (see the report's pending gates).
 */
export function decideFailureClearing(input: ClearingInputs): ClearingDecision {
  const reasons: BoundaryProblem[] = [];
  const { evidence, job, profile, existingFailure, failureSelection, ordering } = input;

  const problems = executionEvidenceProblems(evidence, job, profile);
  if (problems.length > 0) {
    reasons.push({
      code: "EVIDENCE_INCONSISTENT",
      detail: `evidence failed validation: ${problems.map((p) => p.code).join(", ")}`,
    });
  }
  // A COMPLETE `failed` candidate is authoritative and may clear one prior
  // failure it fully re-proves, while still failing other checks of its own: the
  // candidate stays failed, and only that one prior finding is displaced. The
  // strength of the decision comes from the re-proof gates below, not from the
  // candidate's overall label. Non-authoritative states are refused a few lines
  // down by `evidenceAuthority`, which also catches excluded participants.
  if (!AUTHORITATIVE_STATES.includes(evidence.status)) {
    reasons.push({
      code: "NOT_AN_AUTHORITATIVE_OUTCOME",
      detail: `status ${evidence.status} is not an executed outcome`,
    });
  }
  // Authority is checked here as well as inside acceptanceCoverage, because a
  // status that merely fails to contradict itself must not clear anything: a
  // superseded or coverage-limited record is consistent and still ineligible.
  const authority = evidenceAuthority(evidence);
  if (authority !== "current") {
    reasons.push({
      code: authority === "limited" ? "COVERAGE_LIMITED" : "NOT_AUTHORITATIVE",
      detail: authorityReasonFor(evidence),
    });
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
  if (!isOrdinal(ordering.ordinal) || !isOrdinal(ordering.currentOrdinal)) {
    reasons.push({
      code: "MISSING_ORDERING",
      detail: "attempt ordinals must be positive safe integers assigned by the server",
    });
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

  const coverage = acceptanceCoverage(evidence, job, profile);
  if (!coverage.ok) {
    reasons.push({
      code: "COVERAGE_UNAVAILABLE",
      detail: "coverage could not be computed from invalid evidence",
    });
  } else if (coverage.authority !== "current") {
    reasons.push({
      code: "COVERAGE_NOT_AUTHORITATIVE",
      detail: coverage.authorityReason,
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

  // Coverage credits a criterion as soon as ONE approved check mapping to it
  // passed. That is the right rule for reporting an observation, and the wrong
  // one for displacing a failure: a criterion mapped by two checks is not
  // re-proven while the other check is failing or was never run in this attempt.
  // The gate matters now that a `failed` candidate may clear.
  const notFullyReproven = existingFailure.uncoveredAcceptanceIds.filter((a) =>
    profile.commands.some((c) => c.acceptanceIds.includes(a) && !reProven.has(c.checkId)),
  );
  if (notFullyReproven.length > 0) {
    reasons.push({
      code: "ACCEPTANCE_NOT_FULLY_REPROVEN",
      detail: `an approved check backing these criteria did not pass in this attempt: ${notFullyReproven.join(", ")}`,
    });
  }

  // Participant containment, from the failing candidate's ACTUAL resolved
  // selection. An absent selection is a gap, never an assumed empty set.
  if (failureSelection === null) {
    reasons.push({
      code: "MISSING_FAILURE_SELECTION",
      detail:
        "the failing candidate's resolved participant selection was not supplied, so containment cannot be established",
    });
  } else if (failureSelection.candidateDigest !== existingFailure.candidateDigest) {
    reasons.push({
      code: "FAILURE_SELECTION_UNBOUND",
      detail:
        "the resolved selection is not bound to this failure's candidate digest; it may describe a different candidate",
    });
  } else if (failureSelection.attemptId !== existingFailure.attemptId) {
    reasons.push({
      code: "FAILURE_SELECTION_UNBOUND",
      detail:
        "the resolved selection describes a different attempt of the same candidate; a retry shares the digest but is not the same attempt",
    });
  } else {
    const nowIncluded = new Set(job.participants.map((p) => p.sessionId));
    const dropped = failureSelection.includedSessionIds.filter((s) => !nowIncluded.has(s));
    if (dropped.length > 0) {
      reasons.push({
        code: "PARTICIPANTS_DROPPED",
        detail: `the failing candidate included participants this candidate does not: ${dropped.join(", ")}`,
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
