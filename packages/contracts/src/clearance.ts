import type { BoundaryProblem } from "./boundaries.js";
import type { CheckProfile, RunnerJob } from "./runnerjob.js";
import { candidateDigest } from "./runnerjob.js";
import {
  decideFailureClearing,
  isOrdinal,
  type AttemptOrdering,
  type ClearingDecision,
  type ExecutionEvidence,
  type ExistingFailure,
  type ResolvedFailureSelection,
  type SourcePosition,
} from "./evidence.js";

/**
 * Per-persisted-failure clearance, per the analysis evidence adoption decision
 * v1 ("Reconciliation clearance is per failure, not per check").
 *
 * A bare `clearedCheckIds` list is not authority. Two persisted failures can
 * name the same check while covering different participants, different previous
 * attempts, or different versions of the record; a decision that clears one must
 * not clear the other. Renaming a string list cannot make an invalid resolution
 * unrepresentable, and neither can a boolean or a TypeScript brand.
 *
 * WHAT THIS IS. A pure matcher over facts the server has already resolved from
 * trusted storage. It runs `decideFailureClearing` once per persisted failure and
 * returns one record per failure, cleared or not, with every refusal reason
 * attached. It is an internal trusted-server boundary.
 *
 * WHAT THIS IS NOT. It is not proof that anything executed, and not a
 * substitute for ingress validation or provenance. Nothing here authenticates
 * the runner. Persistence, routes, auth, the queue and analysis reconciliation
 * are all out of scope and are NOT implemented.
 *
 * THE APPLY TRANSACTION STILL RECHECKS. These records are computed from a read.
 * Before writing, the server must, in the same transaction: re-resolve the
 * current source position and the current attempt ordinal; re-read each
 * persisted failure and confirm its version still equals the `failureVersion`
 * recorded here; and abandon any record whose facts moved. An obsolete
 * computation must never replace, resolve or downgrade a newer finding.
 *
 * SCOPE-ONLY RECONCILIATION IS SEPARATE. Risk findings that come from scope
 * observation rather than execution have their own server observation currency.
 * They must not be routed through this helper, because doing so would require
 * inventing a runner attempt that never happened.
 */

/**
 * Identity of the persisted failure a clearance is bound to.
 *
 * `findingId` alone is insufficient: a finding ID is reusable across rewrites of
 * the underlying record, so a decision computed against one version must not
 * apply to a later one. The server bumps `version` on every write.
 */
export interface PersistedFailureIdentity {
  readonly findingId: string;
  readonly version: number;
}

/** One persisted failure, with everything needed to decide it independently. */
export interface FailureClearanceCase {
  /** The failure's identity and version AS READ when this case was assembled. */
  readonly identity: PersistedFailureIdentity;
  /**
   * The version currently in storage, re-read by the caller. When it differs
   * from `identity.version` the record changed underneath this computation and
   * cannot be cleared by it.
   */
  readonly persistedVersion: number;
  readonly failure: ExistingFailure;
  /** Resolved from trusted storage. Absence is a gap, never an empty set. */
  readonly selection: ResolvedFailureSelection | null;
}

export interface ClearanceMatchInputs {
  readonly evidence: ExecutionEvidence;
  /** The CURRENT job: epoch, profile, image and policy identity. */
  readonly job: RunnerJob;
  /** The approved profile, from server approval storage. */
  readonly profile: CheckProfile;
  readonly ordering: AttemptOrdering;
  readonly evidencePosition: SourcePosition;
  readonly currentPosition: SourcePosition;
  readonly cases: readonly FailureClearanceCase[];
}

/**
 * One decision, bound to one persisted failure.
 *
 * Both sides of the transition are recorded: the previous candidate and attempt
 * the failure came from, and the current candidate and attempt that is claiming
 * to displace it. A record whose fields do not match the rows the apply
 * transaction re-reads is discarded there.
 */
export interface ClearanceRecord {
  readonly findingId: string;
  readonly failureVersion: number;
  readonly previousCandidateDigest: string;
  readonly previousAttemptId: string;
  readonly currentCandidateDigest: string;
  readonly currentAttemptId: string;
  readonly currentOrdinal: number;
  readonly cleared: boolean;
  /** Every reason it may not clear, so a gap is visible rather than implicit. */
  readonly reasons: readonly BoundaryProblem[];
}

export type ClearanceMatch =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | {
      readonly ok: true;
      /** One per supplied case, in the order supplied, cleared or not. */
      readonly records: readonly ClearanceRecord[];
      /** Only the cleared subset. Hand ONLY these to reconciliation. */
      readonly approved: readonly ClearanceRecord[];
    };

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

function stringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((v) => nonEmptyString(v));
}

/**
 * Runtime shape check for one case.
 *
 * Accepts `unknown` deliberately. These rows are read from storage and cross a
 * serialization boundary; a TypeScript annotation on them validates nothing, and
 * a malformed row must produce a typed problem rather than a TypeError from
 * whatever reads it next.
 */
export function failureClearanceCaseProblems(value: unknown): BoundaryProblem[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ code: "NOT_A_CLEARANCE_CASE", detail: "clearance case must be an object" }];
  }
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });
  const c = value as Record<string, unknown>;

  const identity = c["identity"];
  if (typeof identity !== "object" || identity === null || Array.isArray(identity)) {
    bad("BAD_FAILURE_IDENTITY", "identity must be an object carrying findingId and version");
  } else {
    const id = identity as Record<string, unknown>;
    if (!nonEmptyString(id["findingId"])) {
      bad("BAD_FAILURE_IDENTITY", "findingId must be a non-empty well-formed string");
    }
    if (!isOrdinal(id["version"])) {
      bad("BAD_FAILURE_VERSION", "identity.version must be a positive safe integer");
    }
  }
  if (!isOrdinal(c["persistedVersion"])) {
    bad("BAD_FAILURE_VERSION", "persistedVersion must be a positive safe integer");
  }

  const failure = c["failure"];
  if (typeof failure !== "object" || failure === null || Array.isArray(failure)) {
    bad("BAD_EXISTING_FAILURE", "failure must be an object");
  } else {
    const f = failure as Record<string, unknown>;
    if (!nonEmptyString(f["candidateDigest"])) {
      bad("BAD_EXISTING_FAILURE", "failure.candidateDigest must be a non-empty string");
    }
    if (!nonEmptyString(f["attemptId"])) {
      bad("BAD_EXISTING_FAILURE", "failure.attemptId must be a non-empty string");
    }
    for (const key of ["failedCheckIds", "uncoveredAcceptanceIds", "excludedSessions"]) {
      if (!stringArray(f[key])) {
        bad("BAD_EXISTING_FAILURE", `failure.${key} must be an array of non-empty strings`);
      }
    }
  }

  const selection = c["selection"];
  if (selection === null) {
    // An absent selection is a legitimate input shape. It is a GAP, refused by
    // the decision with MISSING_FAILURE_SELECTION, not a malformed row.
  } else if (typeof selection !== "object" || Array.isArray(selection)) {
    bad("BAD_FAILURE_SELECTION", "selection must be an object or null");
  } else {
    const sel = selection as Record<string, unknown>;
    if (!nonEmptyString(sel["candidateDigest"])) {
      bad("BAD_FAILURE_SELECTION", "selection.candidateDigest must be a non-empty string");
    }
    if (!nonEmptyString(sel["attemptId"])) {
      bad("BAD_FAILURE_SELECTION", "selection.attemptId must be a non-empty string");
    }
    for (const key of ["includedSessionIds", "excludedSessionIds"]) {
      if (!stringArray(sel[key])) {
        bad("BAD_FAILURE_SELECTION", `selection.${key} must be an array of non-empty strings`);
      }
    }
  }

  return problems;
}

/**
 * Decide every supplied persisted failure against one attempt's evidence.
 *
 * Each case is decided on its OWN facts. Two failures naming the same check get
 * two independent decisions, because their previous selections, previous
 * attempts and record versions differ. A failure whose record moved underneath
 * this computation is refused rather than cleared on stale data.
 *
 * Returns `ok: false` only when an input row is malformed. A well-formed case
 * that simply may not clear appears in `records` with its reasons, so a caller
 * that ignores refusals still cannot mistake one for a clearance.
 */
export function matchFailureClearances(input: ClearanceMatchInputs): ClearanceMatch {
  const problems: BoundaryProblem[] = [];
  input.cases.forEach((c, i) => {
    for (const p of failureClearanceCaseProblems(c)) {
      problems.push({ code: p.code, detail: `case ${String(i)}: ${p.detail}` });
    }
  });
  const seen = new Set<string>();
  for (const c of input.cases) {
    const key = (c as FailureClearanceCase).identity?.findingId;
    if (typeof key === "string") {
      if (seen.has(key)) {
        problems.push({
          code: "DUPLICATE_FAILURE_CASE",
          detail: `finding ${key} appears more than once; one failure gets one decision`,
        });
      }
      seen.add(key);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const currentCandidateDigest = candidateDigest(input.job);

  const records = input.cases.map((c): ClearanceRecord => {
    const decision: ClearingDecision = decideFailureClearing({
      evidence: input.evidence,
      job: input.job,
      profile: input.profile,
      existingFailure: c.failure,
      failureSelection: c.selection,
      ordering: input.ordering,
      evidencePosition: input.evidencePosition,
      currentPosition: input.currentPosition,
    });

    const reasons = [...decision.reasons];
    if (c.persistedVersion !== c.identity.version) {
      reasons.push({
        code: "FAILURE_VERSION_CHANGED",
        detail: `finding ${c.identity.findingId} was version ${String(c.identity.version)} when this decision was computed and is now version ${String(c.persistedVersion)}`,
      });
    }

    return {
      findingId: c.identity.findingId,
      failureVersion: c.identity.version,
      previousCandidateDigest: c.failure.candidateDigest,
      previousAttemptId: c.failure.attemptId,
      currentCandidateDigest,
      currentAttemptId: input.evidence.attemptId,
      currentOrdinal: input.ordering.currentOrdinal,
      cleared: reasons.length === 0,
      reasons,
    };
  });

  return { ok: true, records, approved: records.filter((r) => r.cleared) };
}
