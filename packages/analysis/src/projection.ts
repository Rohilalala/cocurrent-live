/**
 * `projectDemoStatus` — an integration-only projection of ONE runner result.
 *
 * WHAT THIS IS. A pure function that takes the facts a server has already persisted or
 * resolved (the dispatched job, the approved profile, the selected snapshots, the declared
 * scopes, the approved graph, the server-assigned attempt identity and ordering, and the
 * runner's own reported outcome), assembles the minimum shared `ExecutionEvidence` those
 * facts support, runs the existing classification, consistency, identity and mapping
 * helpers over it, and returns a plain object a caller can place under an HTTP
 * `status.projection` key.
 *
 * WHAT THIS IS NOT.
 * - It is **not a public wire schema**. The input shape below is an integration contract
 *   between this package and the demo caller; nothing here is added to
 *   specs/protocol.schema.json, and the only wire objects emitted are `Finding`s in their
 *   existing approved shape.
 * - It **cannot establish execution provenance**. It never observes a container. Matching
 *   an approved image digest proves the runner was CONFIGURED with the approved identity,
 *   never that the image with that digest ran. Provenance is caller-owned and unproven.
 * - It is **not a reconciliation apply step**. It never marks a persisted `Finding`
 *   resolved. Immutable result history plus a current pointer is the demo design; the
 *   database apply transaction is deferred and is not simulated here.
 * - A `current_passed` state means the mapped approved checks passed for exactly this
 *   candidate. It is **not** overall application correctness and **not** human acceptance.
 *
 * IDENTITY IS SUPPLIED, NEVER INVENTED. Every fact this function needs comes from the
 * arguments. Nothing is filled from a clock, an array position, `graph.baseRevision` or an
 * arbitrary hash. A missing or inconsistent identity fact makes the result non-current and
 * verifies nothing; it never degrades into an optimistic default.
 */
import type { CheckOutcome, CheckProfile, ExecutionEvidence, RunnerJob } from '@cocurrent/contracts';
import {
  candidateDigest,
  candidateSnapshotHashes,
  checkProfileDigest,
  compareSourcePosition,
  isOrdinal,
} from '@cocurrent/contracts';
import type { AnalysisResult, ApprovedGraph, CandidateStatus, DeclaredScope, Finding, SnapshotSummary } from './types.js';
import { ANALYSIS_NOT_PROVEN, classify } from './classify.js';
import { approvedRecordsBearingOnCheck, indexGraph } from './graph.js';
import { sortUnique } from './paths.js';

/** Per-session selected snapshot sequence, as the server admitted it. */
export type DemoSourcePosition = {
  specRevision: number;
  sequences: Readonly<Record<string, number>>;
};

/** One check outcome exactly as the runner reported it. Actual facts only. */
export type DemoCheckResult = {
  checkId: string;
  result: 'passed' | 'failed' | 'not_run';
  exitCode: number | null;
  termination?: CheckOutcome['termination'];
};

/** What the runner reported for this attempt. */
export type DemoRunnerResult = {
  candidateDigest: string;
  attemptId: string;
  status: CandidateStatus;
  checks: readonly DemoCheckResult[];
  /** Bounded pointer to logs. A pointer, never provenance. */
  logs?: string;
  /** Why the attempt could not be set up, when `status` is `setup_required`. */
  setupReason?: string;
  /** Saved files the run did not look at (apps/runner check-file.ts). */
  leftOut?: { readonly paths: readonly { readonly path: string }[]; readonly count: number };
};

/**
 * The attempt the server currently regards as authoritative, plus the latest admitted
 * source.
 *
 * This must be the CURRENT PREPARED ATTEMPT and the LATEST ADMITTED SOURCE, never the
 * result's own identity copied into a current-looking label. The distinction bites when a
 * save is admitted before a replacement attempt is prepared: `attemptId` and `ordinal` may
 * still match this result while `sourcePosition.sequences` has already moved on. That case
 * is `historical`, not `current`.
 *
 * `null` means the server could not resolve a current attempt at all. That is a gap: the
 * result is reported as non-current with a stated reason, never assumed current.
 */
export type DemoCurrentIdentity = {
  candidateDigest: string;
  attemptId: string;
  ordinal: number;
  sourcePosition: DemoSourcePosition;
};

export type ProjectDemoStatusInput = {
  /** The shared RunnerJob this result belongs to, from the persisted dispatch. */
  job: RunnerJob;
  /** Server-assigned identity and order for THIS result. */
  attemptId: string;
  ordinal: number;
  /** The source position the RESULT's job describes. Not the current one. */
  sourcePosition: DemoSourcePosition;
  result: DemoRunnerResult;
  /** The current prepared attempt and latest admitted source, or null when unresolved. */
  currentIdentity: DemoCurrentIdentity | null;
  approvedGraph: ApprovedGraph;
  /** The approved profile from trusted bootstrap. Its digest is RECOMPUTED, never trusted. */
  profile: CheckProfile;
  /** Exactly the snapshots selected for the job participants. Server supplied. */
  snapshots: readonly SnapshotSummary[];
  /** Declared scopes for the bound sessions. Server supplied. */
  scopes: readonly DeclaredScope[];
  /**
   * Required participants the candidate deliberately left out, as the server's selection
   * recorded them. Non-empty makes the evidence coverage-limited. Absent means none.
   */
  excludedSessions?: readonly string[];
};

/**
 * Why this result is not current verification. Each is a stated refusal, never a silent
 * downgrade, and each keeps the runner's actual outcome visible.
 */
export type DemoNonCurrentReason =
  | 'NO_CURRENT_IDENTITY'
  | 'IDENTITY_INCONSISTENT'
  | 'NOT_THE_CURRENT_CANDIDATE'
  | 'NOT_THE_CURRENT_ATTEMPT'
  | 'STALE_ATTEMPT'
  | 'SOURCE_MOVED'
  | 'PROFILE_NOT_FOR_THIS_JOB'
  | 'PARTICIPANTS_NOT_SELECTED'
  /**
   * The supplied result position does not describe the dispatched job. An inconsistency,
   * not a stale attempt: the position a result describes is exactly what the job selected.
   */
  | 'SOURCE_POSITION_NOT_FOR_THIS_JOB'
  | 'EVIDENCE_REFUSED';

export type DemoState =
  | 'current_passed'
  | 'current_failed'
  | 'historical'
  | 'setup_required'
  | 'conflict'
  | 'incomplete'
  | 'cancelled';

export type DemoProjection = {
  /** True only for a consistent result that IS the current attempt over the current source. */
  current: boolean;
  state: DemoState;
  candidateDigest: string;
  attemptId: string;
  ordinal: number;
  sourcePosition: DemoSourcePosition;
  /** Every reason currency was refused. Empty when `current` is true. */
  nonCurrentReasons: { code: DemoNonCurrentReason; detail: string }[];
  /** Approved `Finding` objects, wire shape unchanged. */
  findings: Finding[];
  verifiedCheckIds: string[];
  /** Authoritative coverage only. Empty unless this is a current, complete result. */
  coveredAcceptanceIds: string[];
  /** Real passing observations, regardless of authority. Never presented as coverage. */
  observedPassedAcceptanceIds: string[];
  /**
   * Approved acceptance criteria this profile maps to NO check at all. Manual or
   * unverified: `ac.manual` belongs here and must never appear in `coveredAcceptanceIds`.
   */
  unverifiedAcceptanceIds: string[];
  /** Approved criteria the profile maps but this result did not authoritatively cover. */
  uncoveredAcceptanceIds: string[];
  /** The runner's actual per-check outcomes, preserved verbatim. */
  checkOutcomes: { checkId: string; result: string; exitCode: number | null; termination: string | null }[];
  /** Bounded pointer the caller supplied, if any. A pointer, never provenance. */
  logsRef: string | null;
  setupReason: string | null;
  notProven: string[];
  /** The full analysis result, for a caller that wants the ignored/rejected detail. */
  analysis: AnalysisResult;
};

const CONFLICT_STATES: readonly CandidateStatus[] = ['conflict'];

function positionsEqual(left: DemoSourcePosition, right: DemoSourcePosition): boolean {
  return compareSourcePosition(left, right) === 'same';
}

/**
 * The source position the DISPATCHED JOB actually describes.
 *
 * Derived from `job.specRevision` and the complete `job.participants` session-to-sequence
 * mapping, and from nothing else. This is the only position in this module that is a
 * derived fact rather than a caller-supplied label.
 */
function jobSourcePosition(job: RunnerJob): DemoSourcePosition {
  const sequences: Record<string, number> = {};
  for (const participant of job.participants) sequences[participant.sessionId] = participant.sequence;
  return { specRevision: job.specRevision, sequences };
}

/** Shape problems in a caller-supplied position. A label with a bad number is not a position. */
function positionShapeProblem(position: DemoSourcePosition, where: string): string | null {
  if (!Number.isSafeInteger(position.specRevision)) {
    return where + ' specRevision must be a safe integer';
  }
  if (typeof position.sequences !== 'object' || position.sequences === null || Array.isArray(position.sequences)) {
    return where + ' sequences must be an object mapping sessionId to sequence';
  }
  const bad = Object.entries(position.sequences).filter(
    ([, sequence]) => !Number.isSafeInteger(sequence) || (sequence as number) < 0,
  );
  if (bad.length > 0) {
    return where + ' sequences must be non-negative safe integers; bad entries: ' + bad.map(([id]) => id).join(', ');
  }
  return null;
}

/**
 * Bind the RESULT's supplied source position to the job it claims to describe.
 *
 * This exists because comparing `sourcePosition` only against
 * `currentIdentity.sourcePosition` compares two CALLER-SUPPLIED LABELS to each other: a
 * caller that advances the same session in both labels satisfies that comparison while the
 * job and the supplied snapshots still name the old sequence, and the result is reported as
 * current verification. Coordinator defect D1, reproduced against the published example
 * before this check existed.
 *
 * The position a result describes is not a matter of opinion: it is exactly what the
 * dispatched job selected. So the supplied label must match the derived position exactly —
 * same approved revision, same set of session keys with neither absent nor extra, and the
 * same sequence for every one. Anything else is an INCONSISTENCY, not a stale attempt, and
 * it verifies and covers nothing.
 *
 * `currentIdentity.sourcePosition` is deliberately NOT bound this way. It is the separately
 * supplied latest admitted source and is expected to be ahead of the job; it is never
 * normalized or rewritten into the job's older position.
 */
function sourcePositionBindingProblem(input: ProjectDemoStatusInput): string | null {
  const shape = positionShapeProblem(input.sourcePosition, 'result sourcePosition');
  if (shape !== null) return shape;

  const derived = jobSourcePosition(input.job);
  if (input.sourcePosition.specRevision !== derived.specRevision) {
    return (
      'result sourcePosition claims approved revision ' +
      String(input.sourcePosition.specRevision) +
      ' but the dispatched job is bound to revision ' +
      String(derived.specRevision)
    );
  }

  const supplied = new Set(Object.keys(input.sourcePosition.sequences));
  const expected = new Set(Object.keys(derived.sequences));
  const absent = [...expected].filter((id) => !supplied.has(id)).toSorted();
  const extra = [...supplied].filter((id) => !expected.has(id)).toSorted();
  if (absent.length > 0) {
    return 'result sourcePosition omits job participant(s): ' + absent.join(', ');
  }
  if (extra.length > 0) {
    return 'result sourcePosition names session(s) the job did not select: ' + extra.join(', ');
  }

  // Values are compared through the shared relation, so this reuses the approved
  // convention rather than becoming a second freshness algorithm.
  if (compareSourcePosition(input.sourcePosition, derived) !== 'same') {
    const drifted = [...expected]
      .filter((id) => input.sourcePosition.sequences[id] !== derived.sequences[id])
      .toSorted();
    return (
      'result sourcePosition disagrees with the sequence the dispatched job selected for session(s): ' +
      drifted
        .map(
          (id) =>
            id +
            ' (label ' +
            String(input.sourcePosition.sequences[id]) +
            ', job ' +
            String(derived.sequences[id]) +
            ')',
        )
        .join(', ')
    );
  }
  return null;
}

/** Acceptance ids the approved graph declares but the approved profile maps to no check. */
function unverifiedAcceptanceIds(graph: ApprovedGraph, profile: CheckProfile): string[] {
  const mapped = new Set(profile.commands.flatMap((command) => command.acceptanceIds));
  return sortUnique(
    graph.nodes.filter((node) => node.kind === 'acceptance' && !mapped.has(node.id)).map((node) => node.id),
  );
}

/**
 * A locator for one check's stored evidence record. DEMO CONVENTION, decided by the
 * coordinator.
 *
 * The shared validator requires a COMPLETED check row to carry a non-empty `evidenceRef`.
 * A missing log reference alone must NOT turn an otherwise validated executed result into
 * a refusal, so when no reference is supplied this composes the deterministic locator
 *
 *     runner://<candidateDigest>/<attemptId>/<checkId>
 *
 * from identity the caller already supplied and from nothing else. No clock, array
 * position, `graph.baseRevision` or arbitrary hash is involved.
 *
 * WHAT IT MEANS. It identifies the stored attempt/check evidence record, under which C1
 * persists the raw actual runner result. It does NOT assert that a separate log file or an
 * HTTP retrieval endpoint exists, and it never establishes execution provenance.
 *
 * LOGS AND REFERENCES ARE DISTINCT. `result.logs` is a bounded record LOCATOR that C1's
 * integration wrapper supplies deliberately. Raw stdout, stderr or a logs object must never
 * be passed here and must never become `evidenceRef` or `logsRef`; the raw output stays in
 * the server result. This is a demo convention only: no global schema change and no new log
 * service.
 */
function evidenceRefFor(result: DemoRunnerResult, checkId: string): string {
  if (result.logs !== undefined && result.logs.length > 0) return result.logs;
  return 'runner://' + result.candidateDigest + '/' + result.attemptId + '/' + checkId;
}

/**
 * Build the minimum shared `ExecutionEvidence` these inputs support.
 *
 * Each field is derived from exactly one authoritative source and from nothing else:
 * identity from the persisted job, the acceptance mapping from the approved profile, the
 * snapshot sequence from the job's own participants, and result, exits and termination
 * from the runner's explicit report. `executedImageDigest` is the runner's claim about
 * what it ran; it is compared against the approved identity downstream and it attests
 * nothing on its own.
 */
export function buildEvidence(input: ProjectDemoStatusInput): ExecutionEvidence {
  const approvedFor = new Map(input.profile.commands.map((command) => [command.checkId, [...command.acceptanceIds]]));
  const checks: CheckOutcome[] = input.result.checks.map((check) => {
    const base = {
      checkId: check.checkId,
      // Never widened: a check may only claim what the APPROVED PROFILE maps to it, so an
      // unapproved check reports no acceptance ids and is refused upstream as unapproved.
      acceptanceIds: approvedFor.get(check.checkId) ?? [],
      exitCode: check.exitCode,
      result: check.result,
      evidenceRef: evidenceRefFor(input.result, check.checkId),
    };
    return check.termination === undefined ? base : { ...base, termination: check.termination };
  });
  return {
    candidateDigest: input.result.candidateDigest,
    attemptId: input.result.attemptId,
    epochId: input.job.epochId,
    specRevision: input.job.specRevision,
    snapshotHashes: candidateSnapshotHashes(input.job),
    checkProfileDigest: input.job.checkProfileDigest,
    executedImageDigest: input.job.runnerImageDigest,
    status: input.result.status,
    checks,
    excludedSessions: [...(input.excludedSessions ?? [])],
    ...(input.result.leftOut === undefined ? {} : {
      leftOut: { paths: input.result.leftOut.paths.map((entry) => entry.path), count: input.result.leftOut.count },
    }),
  };
}

/**
 * Identity refusals this function owns independently of the caller.
 *
 * The dispatch states that the caller is being fixed to supply these correctly. That is
 * exactly why they are re-checked here: a projection that trusted its caller would report
 * a green demo from a mislabelled input.
 */
function identityRefusals(input: ProjectDemoStatusInput): { code: DemoNonCurrentReason; detail: string }[] {
  const refusals: { code: DemoNonCurrentReason; detail: string }[] = [];
  const add = (code: DemoNonCurrentReason, detail: string): void => void refusals.push({ code, detail });

  // The profile must be the one this job was approved under, established by RECOMPUTING
  // its digest from its content. The supplied digest string is data, never authority.
  if (checkProfileDigest(input.profile) !== input.job.checkProfileDigest) {
    add(
      'PROFILE_NOT_FOR_THIS_JOB',
      'the supplied approved profile does not hash to this job check-profile digest, so it is not the profile this candidate was approved under',
    );
  }

  const expected = candidateDigest(input.job);
  if (input.result.candidateDigest !== expected) {
    add('IDENTITY_INCONSISTENT', 'the runner result describes a different candidate than the job it was dispatched for');
  }
  if (input.result.attemptId !== input.attemptId) {
    add('IDENTITY_INCONSISTENT', 'the runner result attempt id differs from the server-assigned attempt id for this result');
  }
  if (!isOrdinal(input.ordinal)) {
    add('IDENTITY_INCONSISTENT', 'the server-assigned ordinal must be a positive safe integer; it is not derivable from an array position');
  }

  // Every participant the job selected must have a supplied snapshot with the SAME
  // manifest hash, in the association the job records. A missing or misordered participant
  // is refused rather than tolerated.
  const observed = new Map(input.snapshots.map((snapshot) => [snapshot.sessionId, snapshot]));
  const missing = input.job.participants.filter((participant) => !observed.has(participant.sessionId));
  if (missing.length > 0) {
    add(
      'PARTICIPANTS_NOT_SELECTED',
      'no snapshot was supplied for job participant(s): ' + missing.map((p) => p.sessionId).join(', '),
    );
  }
  const mismatched = input.job.participants.filter((participant) => {
    const snapshot = observed.get(participant.sessionId);
    return snapshot !== undefined && snapshot.manifestHash !== participant.manifestHash;
  });
  if (mismatched.length > 0) {
    add(
      'PARTICIPANTS_NOT_SELECTED',
      'the supplied snapshot does not carry the manifest the job selected for session(s): ' +
        mismatched.map((p) => p.sessionId).join(', '),
    );
  }
  const extra = input.snapshots.filter(
    (snapshot) => !input.job.participants.some((participant) => participant.sessionId === snapshot.sessionId),
  );
  if (extra.length > 0) {
    add(
      'PARTICIPANTS_NOT_SELECTED',
      'snapshot(s) were supplied for session(s) the job did not select: ' + extra.map((s) => s.sessionId).join(', '),
    );
  }

  // Bind the RESULT's position to the job independently, before any label-to-label
  // comparison. Without this, two matching caller labels are enough to claim currency.
  const binding = sourcePositionBindingProblem(input);
  if (binding !== null) add('SOURCE_POSITION_NOT_FOR_THIS_JOB', binding);

  const current = input.currentIdentity;
  if (current === null) {
    add(
      'NO_CURRENT_IDENTITY',
      'the server did not resolve a current attempt, so this result cannot be shown as current verification',
    );
    return refusals;
  }
  if (current.candidateDigest !== input.result.candidateDigest) {
    add('NOT_THE_CURRENT_CANDIDATE', 'the current candidate is not the one this result verified');
  }
  if (current.attemptId !== input.result.attemptId) {
    add('NOT_THE_CURRENT_ATTEMPT', 'a newer attempt has been prepared for this candidate');
  }
  // The latest admitted source is a separately supplied fact and is EXPECTED to be ahead of
  // the job, so it is shape-checked but never bound to the job and never rewritten.
  const currentShape = positionShapeProblem(current.sourcePosition, 'currentIdentity sourcePosition');
  if (currentShape !== null) add('IDENTITY_INCONSISTENT', currentShape);
  if (!isOrdinal(current.ordinal)) {
    add('IDENTITY_INCONSISTENT', 'the current ordinal must be a positive safe integer assigned by the server');
  } else if (isOrdinal(input.ordinal) && input.ordinal !== current.ordinal) {
    add(
      'STALE_ATTEMPT',
      'attempt ordinal ' + String(input.ordinal) + ' is not the current ordinal ' + String(current.ordinal),
    );
  }
  // The case the dispatch names explicitly: a save admitted BEFORE a replacement attempt
  // was prepared. The attempt still matches; the sequences do not.
  if (!positionsEqual(input.sourcePosition, current.sourcePosition)) {
    add(
      'SOURCE_MOVED',
      'source position is ' +
        compareSourcePosition(input.sourcePosition, current.sourcePosition) +
        ' relative to the latest admitted source, so newer saved work is not covered by this result',
    );
  }
  return refusals;
}

function stateFor(status: CandidateStatus, current: boolean, anyCheckFailed: boolean): DemoState {
  if (CONFLICT_STATES.includes(status)) return 'conflict';
  if (status === 'setup_required') return 'setup_required';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'incomplete') return 'incomplete';
  if (!current) return 'historical';
  if (status === 'passed' && !anyCheckFailed) return 'current_passed';
  return 'current_failed';
}

/**
 * Project one runner result into the demo status view.
 *
 * Deterministic and side-effect free: the returned object depends only on the argument
 * values, never on their array order, and it persists nothing.
 */
export function projectDemoStatus(input: ProjectDemoStatusInput): DemoProjection {
  const evidence = buildEvidence(input);
  const refusals = identityRefusals(input);
  const index = indexGraph(input.approvedGraph);

  // The existing classifier does the real work. It is given the SAME job and profile, so
  // its own identity and consistency gates run over this evidence unchanged.
  const analysis: AnalysisResult = classify(
    {
      projectId: input.approvedGraph.projectId,
      epochId: input.job.epochId,
      job: input.job,
      approvedProfile: input.profile,
      scopes: [...input.scopes],
      snapshots: [...input.snapshots],
      evidence: [evidence],
    },
    input.approvedGraph,
  );

  if (analysis.ignoredEvidence.length > 0 || analysis.rejectedEvidence.length > 0) {
    const detail = [
      ...analysis.ignoredEvidence.map((item) => item.reason + ': ' + item.detail),
      ...analysis.rejectedEvidence.map((item) => item.code + ': ' + item.detail),
    ].join(' | ');
    refusals.push({ code: 'EVIDENCE_REFUSED', detail });
  }

  const current = refusals.length === 0;
  const anyCheckFailed = input.result.checks.some((check) => check.result === 'failed');
  const state = stateFor(input.result.status, current, anyCheckFailed);

  // A result that is not current verifies nothing and covers nothing, whatever it observed.
  const verifiedCheckIds = current ? analysis.verifiedCheckIds : [];
  const coveredAcceptanceIds = current ? analysis.coveredAcceptanceIds : [];

  // Findings are the classifier's own, with execution-bound findings extended to name
  // every approved record the executed check bears on, reached through approved edges.
  // The finding IDENTITY is untouched: subjects do not include `affectedIds`.
  const findings: Finding[] = analysis.findings.map((finding) => {
    if (finding.candidateId === null) return finding;
    const related = finding.affectedIds.flatMap((id) =>
      index.acceptancesFor.has(id) ? approvedRecordsBearingOnCheck(index, id) : [],
    );
    if (related.length === 0) return finding;
    return { ...finding, affectedIds: sortUnique([...finding.affectedIds, ...related]) };
  });

  const mappedAcceptanceIds = sortUnique(input.profile.commands.flatMap((command) => [...command.acceptanceIds]));
  const covered = new Set(coveredAcceptanceIds);

  return {
    current,
    state,
    candidateDigest: input.result.candidateDigest,
    attemptId: input.result.attemptId,
    ordinal: input.ordinal,
    sourcePosition: input.sourcePosition,
    nonCurrentReasons: refusals,
    findings,
    verifiedCheckIds,
    coveredAcceptanceIds,
    observedPassedAcceptanceIds: analysis.observedPassedAcceptanceIds,
    unverifiedAcceptanceIds: unverifiedAcceptanceIds(input.approvedGraph, input.profile),
    uncoveredAcceptanceIds: mappedAcceptanceIds.filter((id) => !covered.has(id)),
    checkOutcomes: input.result.checks.map((check) => ({
      checkId: check.checkId,
      result: check.result,
      exitCode: check.exitCode,
      termination: check.termination?.kind ?? null,
    })),
    logsRef: input.result.logs ?? null,
    setupReason: input.result.setupReason ?? null,
    notProven: [
      ...ANALYSIS_NOT_PROVEN,
      'This projection observes no container: execution provenance is caller-owned and unproven here.',
      'A current_passed state means the mapped approved checks passed for this exact candidate; it is not overall application correctness and not human acceptance.',
      'Acceptance criteria in unverifiedAcceptanceIds are mapped to no approved check and stay manual; no executed check can cover them.',
      'This function never marks a persisted finding resolved: result history stays immutable and the apply transaction is deferred.',
    ],
    analysis,
  };
}
