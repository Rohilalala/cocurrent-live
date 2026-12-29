/**
 * Result consistency for executed-check evidence.
 *
 * Shape validation (src/input.ts) proves the fields have the right types. It does not
 * prove the record describes a real execution: a runner, a replay or a buggy caller can
 * present `result: "passed"` beside a non-zero exit, or a queued candidate that claims
 * completed checks. Those combinations are contradictions, and analysis must never turn
 * them into verified evidence.
 *
 * ## Two layers, deliberately separate
 *
 * The shared `executionEvidenceProblems` from `@cocurrent/contracts` is now the primary
 * gate. It owns everything that depends on candidate identity or the approved profile,
 * which this package could never check on its own: unapproved checks, widened acceptance
 * claims, a profile whose digest is recomputed from its content, and the termination
 * metadata that separates a check which STARTED and was killed from one that never ran.
 *
 * This module keeps only the rules the shared layer does not cover. Every rule it used to
 * duplicate was removed as duplication ONLY after `test/shared-equivalence.test.ts` proved
 * the shared layer refuses each of the original counterexamples; the table below records
 * which rule now enforces what, so the deletion is auditable rather than asserted.
 *
 * | Original local code | Now enforced by |
 * |---|---|
 * | `CHECK_PASSED_WITH_NONZERO_EXIT` | shared `PASSED_WITHOUT_ZERO_EXIT` |
 * | `CHECK_PASSED_WITHOUT_EXIT` | shared `PASSED_WITHOUT_ZERO_EXIT` |
 * | `CHECK_FAILED_WITH_ZERO_EXIT` | shared `FAILED_WITH_ZERO_EXIT` |
 * | `CHECK_NOT_RUN_WITH_EXIT` | shared `NOT_RUN_WITH_EXIT` |
 * | `CHECK_DUPLICATE_ID` | shared `DUPLICATE_CHECK` |
 * | `PRE_EXECUTION_WITH_COMPLETED_CHECK` | shared `COMPLETED_CHECK_BEFORE_EXECUTION` |
 * | `STATUS_PASSED_WITH_FAILED_CHECK` | shared `PASSED_WITHOUT_FULL_COVERAGE` / `UNAPPROVED_CHECK` |
 * | `STATUS_PASSED_WITH_EXCLUDED_SESSIONS` | shared `PASSED_WITH_EXCLUDED_PARTICIPANTS` |
 * | `STATUS_FAILED_WITHOUT_FAILED_CHECK` | shared `FAILED_WITHOUT_A_FAILURE` |
 *
 * The shared layer is also STRICTER than the previous local rule in one respect that is
 * retained deliberately: a `failed` check with a null exit is accepted only when it
 * carries a valid bounded `termination` record. A check that never started is `not_run`,
 * and no exit code is ever invented for either.
 *
 * ## Candidate status / authority matrix (unchanged in meaning, restated against the
 * decided wording)
 *
 * | Candidate status | Authority | May verify a check |
 * |---|---|---|
 * | `passed`, `failed` with no excluded participant | authoritative | yes |
 * | `passed`, `failed` with an excluded participant | coverage-limited | no |
 * | `incomplete` | coverage-limited | no: real observations, no authoritative coverage |
 * | `queued`, `assembling`, `setup_required`, `conflict` | pre-execution | no |
 * | `checking`, `cancelled`, `superseded` | non-final | no |
 */
import type { CheckProfile, ExecutionEvidence, RunnerJob } from '@cocurrent/contracts';
import {
  NON_AUTHORITATIVE_STATES,
  PRE_EXECUTION_STATES,
  evidenceAuthority as recordCoverageAuthority,
  executionEvidenceProblems,
} from '@cocurrent/contracts';
import { AnalysisInputError } from './input.js';

/** Rules this package still owns, because the shared layer does not cover them. */
export type LocalEvidenceProblemCode =
  | 'STATUS_PASSED_WITHOUT_PASSED_CHECK'
  | 'INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS';

/**
 * One contradiction, with the layer that refused it named.
 *
 * `source` exists so a reader can tell an approved shared refusal from an analysis-owned
 * one without matching code strings against two packages.
 */
export type EvidenceProblem = {
  code: LocalEvidenceProblemCode | string;
  detail: string;
  source: 'shared' | 'analysis';
};

/**
 * How much a record's status and exclusions let analysis trust its check outcomes.
 *
 * Now derived from the RECORD, not from the status alone. A `failed` candidate that
 * excluded an expected participant is `coverage_limited`, exactly as `incomplete` is: its
 * observations are real and are preserved, but they are not current project verification.
 * The previous status-only function could not express that.
 */
export type EvidenceAuthority = 'authoritative' | 'coverage_limited' | 'pre_execution' | 'non_final';

export function evidenceAuthority(evidence: ExecutionEvidence): EvidenceAuthority {
  if (PRE_EXECUTION_STATES.includes(evidence.status)) return 'pre_execution';
  if (NON_AUTHORITATIVE_STATES.includes(evidence.status)) return 'non_final';
  return recordCoverageAuthority(evidence) === 'current' ? 'authoritative' : 'coverage_limited';
}

function localProblems(evidence: ExecutionEvidence, profile: CheckProfile): EvidenceProblem[] {
  const problems: EvidenceProblem[] = [];
  const where = 'Candidate ' + evidence.candidateDigest + ' attempt ' + evidence.attemptId;

  // Stricter than upstream: `PASSED_WITHOUT_FULL_COVERAGE` is vacuously satisfied by a
  // profile that approves no commands at all, so an empty profile would let a candidate
  // claim a pass having executed nothing. A pass must rest on at least one passed check.
  if (evidence.status === 'passed' && !evidence.checks.some((check) => check.result === 'passed')) {
    problems.push({
      source: 'analysis',
      code: 'STATUS_PASSED_WITHOUT_PASSED_CHECK',
      detail:
        where +
        ' reports passed without a single passed check' +
        (profile.commands.length === 0 ? ', under an approved profile that maps no checks' : '') +
        '.',
    });
  }

  // Not covered upstream: `incomplete` states that required coverage or participants are
  // missing, so it must name them, or the saved files it left out. An unnamed gap is invisible.
  if (evidence.status === 'incomplete' && evidence.excludedSessions.length === 0 && evidence.leftOut === undefined) {
    problems.push({
      source: 'analysis',
      code: 'INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS',
      detail: where + ' reports incomplete without naming the excluded session(s).',
    });
  }
  return problems;
}

/**
 * Contradictions inside one evidence record, returned in a total order that depends only
 * on the values found and never on the order the checks arrived in. An empty array means
 * the record is self-consistent, which is still weaker than proof that a runner ran it.
 *
 * `job` and `profile` are required because most of these rules are relative to the
 * candidate that was verified and the profile that says what its checks may prove. The
 * profile must come from server approval storage; hashing a participant-supplied document
 * does not approve it, and no function here can tell the difference.
 */
export function evidenceProblems(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  profile: CheckProfile,
): EvidenceProblem[] {
  const problems: EvidenceProblem[] = executionEvidenceProblems(evidence, job, profile).map((problem) => ({
    source: 'shared' as const,
    code: problem.code,
    detail: problem.detail,
  }));
  problems.push(...localProblems(evidence, profile));

  // Sorting by (code, detail) keeps the reported diagnostic identical when a caller sends
  // the same check outcomes in a different array order. Nothing about candidate identity
  // or error semantics changes; only the order in which contradictions are listed.
  return problems.toSorted((left, right) => {
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    if (left.detail !== right.detail) return left.detail < right.detail ? -1 : 1;
    return 0;
  });
}

export type VerificationEligibility =
  | { eligible: true }
  | { eligible: false; code: 'INCONSISTENT_EVIDENCE' | 'NON_FINAL_STATUS' | 'COVERAGE_LIMITED'; detail: string };

/**
 * May the passed checks of this record be reported as current verification?
 *
 * A pass proves only the exact candidate it ran on. A candidate that excluded an expected
 * participant, or that reports `incomplete`, proves the check for a strict subset of the
 * project. Its observations are retained and remain visible, but they earn no authoritative
 * covered criteria and clear no failure. This conservative non-resolving outcome is
 * unchanged by the shared adoption and must not be relaxed.
 */
export function verificationEligibility(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  profile: CheckProfile,
): VerificationEligibility {
  const problems = evidenceProblems(evidence, job, profile);
  const first = problems[0];
  if (first !== undefined) {
    return {
      eligible: false,
      code: 'INCONSISTENT_EVIDENCE',
      detail: problems.map((problem) => problem.code).join(', ') + ': ' + first.detail,
    };
  }
  const authority = evidenceAuthority(evidence);
  if (authority === 'pre_execution' || authority === 'non_final') {
    return {
      eligible: false,
      code: 'NON_FINAL_STATUS',
      detail:
        'Candidate ' +
        evidence.candidateDigest +
        ' is ' +
        evidence.status +
        ', which cannot earn current verification; its observations are historical.',
    };
  }
  if (authority === 'coverage_limited') {
    return {
      eligible: false,
      code: 'COVERAGE_LIMITED',
      detail:
        'Candidate ' +
        evidence.candidateDigest +
        ' covered a strict subset of the expected participants or checks, so its passes are real observations ' +
        'but not project verification and cannot clear a failure.',
    };
  }
  return { eligible: true };
}

/**
 * Strict ingress helper for a caller that prefers to refuse contradictory evidence at its
 * boundary (for example apps/server before persisting a runner report) instead of
 * receiving a non-authoritative diagnostic from classify().
 */
export function assertConsistentEvidence(
  evidence: ExecutionEvidence,
  job: RunnerJob,
  profile: CheckProfile,
  path: string,
): void {
  const problems = evidenceProblems(evidence, job, profile);
  const first = problems[0];
  if (first === undefined) return;
  throw new AnalysisInputError(first.code, path, first.detail);
}
