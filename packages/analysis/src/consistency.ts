/**
 * Result consistency for executed-check evidence.
 *
 * Shape validation (src/input.ts) proves the fields have the right types. It does not
 * prove the record describes a real execution: a runner, a replay or a buggy caller can
 * present `result: "passed"` beside a non-zero exit, or a queued candidate that claims
 * completed checks. Those combinations are contradictions, and analysis must never turn
 * them into verified evidence.
 *
 * Parsing data is not proof that a runner executed it. Trusted execution provenance stays
 * a server and runner responsibility; this module only refuses to believe a record that
 * contradicts itself, and marks non-final states as non-authoritative.
 *
 * ## Candidate status / check result / exit code matrix
 *
 * | Candidate status | Authority | Completed check outcomes | May verify a check |
 * |---|---|---|---|
 * | `passed`, `failed` | authoritative | required and trusted | yes, when no session is excluded |
 * | `incomplete` | authoritative | trusted for the sessions that ran | no: coverage is a strict subset |
 * | `queued`, `assembling`, `setup_required`, `conflict` | pre-execution | forbidden; only `not_run` may appear | no |
 * | `checking`, `cancelled`, `superseded` | non-final | ignored; the attempt has no final result | no |
 *
 * | Check result | Required exit code |
 * |---|---|
 * | `passed` | exactly 0 |
 * | `failed` | non-zero, or null for a killed or timed-out check |
 * | `not_run` | null |
 */
import type { CandidateStatus, CheckExecutionEvidence } from './types.ts';
import { AnalysisInputError } from './input.ts';

export type EvidenceProblemCode =
  | 'CHECK_PASSED_WITH_NONZERO_EXIT'
  | 'CHECK_PASSED_WITHOUT_EXIT'
  | 'CHECK_FAILED_WITH_ZERO_EXIT'
  | 'CHECK_NOT_RUN_WITH_EXIT'
  | 'CHECK_DUPLICATE_ID'
  | 'PRE_EXECUTION_WITH_COMPLETED_CHECK'
  | 'STATUS_PASSED_WITH_FAILED_CHECK'
  | 'STATUS_PASSED_WITHOUT_PASSED_CHECK'
  | 'STATUS_FAILED_WITHOUT_FAILED_CHECK'
  | 'STATUS_PASSED_WITH_EXCLUDED_SESSIONS'
  | 'INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS';

export type EvidenceProblem = { code: EvidenceProblemCode; detail: string };

/** How much a candidate's own status lets analysis trust the check outcomes it carries. */
export type EvidenceAuthority = 'authoritative' | 'pre_execution' | 'non_final';

const PRE_EXECUTION: CandidateStatus[] = ['queued', 'assembling', 'setup_required', 'conflict'];
const AUTHORITATIVE: CandidateStatus[] = ['passed', 'failed', 'incomplete'];

export function evidenceAuthority(status: CandidateStatus): EvidenceAuthority {
  if (AUTHORITATIVE.includes(status)) return 'authoritative';
  if (PRE_EXECUTION.includes(status)) return 'pre_execution';
  return 'non_final';
}

/**
 * Contradictions inside one evidence record, returned in a total order that depends only
 * on the values found and never on the order the checks arrived in. An empty array means
 * the record is self-consistent, which is still weaker than proof that a runner ran it.
 */
export function evidenceProblems(evidence: CheckExecutionEvidence): EvidenceProblem[] {
  const problems: EvidenceProblem[] = [];
  const seen = new Set<string>();
  for (const check of evidence.checks) {
    const where = 'check ' + check.checkId + ' of candidate ' + evidence.candidateId;
    if (seen.has(check.checkId)) {
      problems.push({ code: 'CHECK_DUPLICATE_ID', detail: where + ' appears more than once in one attempt.' });
    }
    seen.add(check.checkId);
    if (check.result === 'passed' && check.exitCode === null) {
      problems.push({
        code: 'CHECK_PASSED_WITHOUT_EXIT',
        detail: where + ' claims to have passed but reports no exit code, so nothing shows it ran to completion.',
      });
    }
    if (check.result === 'passed' && check.exitCode !== null && check.exitCode !== 0) {
      problems.push({
        code: 'CHECK_PASSED_WITH_NONZERO_EXIT',
        detail: where + ' claims to have passed with exit ' + String(check.exitCode) + '; a pass requires exit 0.',
      });
    }
    if (check.result === 'failed' && check.exitCode === 0) {
      problems.push({
        code: 'CHECK_FAILED_WITH_ZERO_EXIT',
        detail: where + ' claims to have failed with exit 0.',
      });
    }
    if (check.result === 'not_run' && check.exitCode !== null) {
      problems.push({
        code: 'CHECK_NOT_RUN_WITH_EXIT',
        detail: where + ' did not run yet reports exit ' + String(check.exitCode) + '.',
      });
    }
  }
  const completed = evidence.checks.filter((check) => check.result !== 'not_run');
  if (evidenceAuthority(evidence.status) === 'pre_execution' && completed.length > 0) {
    problems.push({
      code: 'PRE_EXECUTION_WITH_COMPLETED_CHECK',
      detail:
        'Candidate ' +
        evidence.candidateId +
        ' is ' +
        evidence.status +
        ' but carries ' +
        String(completed.length) +
        ' completed check outcome(s); a candidate that has not executed cannot assert a result.',
    });
  }
  if (evidence.status === 'passed') {
    if (evidence.checks.some((check) => check.result === 'failed')) {
      problems.push({
        code: 'STATUS_PASSED_WITH_FAILED_CHECK',
        detail: 'Candidate ' + evidence.candidateId + ' reports passed while carrying a failed check.',
      });
    }
    if (!evidence.checks.some((check) => check.result === 'passed')) {
      problems.push({
        code: 'STATUS_PASSED_WITHOUT_PASSED_CHECK',
        detail: 'Candidate ' + evidence.candidateId + ' reports passed without a single passed check.',
      });
    }
    if (evidence.excludedSessions.length > 0) {
      problems.push({
        code: 'STATUS_PASSED_WITH_EXCLUDED_SESSIONS',
        detail:
          'Candidate ' +
          evidence.candidateId +
          ' reports an unqualified pass while excluding ' +
          String(evidence.excludedSessions.length) +
          ' expected session(s); that combination must be reported as incomplete.',
      });
    }
  }
  if (evidence.status === 'failed' && !evidence.checks.some((check) => check.result === 'failed')) {
    problems.push({
      code: 'STATUS_FAILED_WITHOUT_FAILED_CHECK',
      detail: 'Candidate ' + evidence.candidateId + ' reports failed without a single failed check.',
    });
  }
  if (evidence.status === 'incomplete' && evidence.excludedSessions.length === 0) {
    problems.push({
      code: 'INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS',
      detail: 'Candidate ' + evidence.candidateId + ' reports incomplete without naming the excluded session(s).',
    });
  }
  // Sorting by (code, detail) keeps the reported diagnostic identical when a caller sends
  // the same check outcomes in a different array order. Nothing about candidate identity
  // or error semantics changes; only the order in which contradictions are listed.
  return problems.sort((left, right) => {
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    if (left.detail !== right.detail) return left.detail < right.detail ? -1 : 1;
    return 0;
  });
}

export type VerificationEligibility =
  | { eligible: true }
  | { eligible: false; code: 'INCONSISTENT_EVIDENCE' | 'NON_FINAL_STATUS' | 'COVERAGE_LIMITED'; detail: string };

/**
 * May the passed checks of this record enter `verifiedCheckIds`?
 *
 * A pass proves only the exact candidate it ran on. A candidate that excluded an expected
 * participant proves the check for a strict subset of the project, so it cannot clear a
 * failure observed over a wider set merely because the check id matches. The current input
 * carries no attempt or coverage identity that could prove one set contains another, so
 * such evidence stays non-resolving and the gap is reported rather than assumed away.
 */
export function verificationEligibility(evidence: CheckExecutionEvidence): VerificationEligibility {
  const problems = evidenceProblems(evidence);
  if (problems.length > 0) {
    return {
      eligible: false,
      code: 'INCONSISTENT_EVIDENCE',
      detail: problems.map((problem) => problem.code).join(', ') + ': ' + problems[0].detail,
    };
  }
  if (evidenceAuthority(evidence.status) !== 'authoritative') {
    return {
      eligible: false,
      code: 'NON_FINAL_STATUS',
      detail: 'Candidate ' + evidence.candidateId + ' is ' + evidence.status + ', which is not a completed attempt.',
    };
  }
  if (evidence.status === 'incomplete' || evidence.excludedSessions.length > 0) {
    return {
      eligible: false,
      code: 'COVERAGE_LIMITED',
      detail:
        'Candidate ' +
        evidence.candidateId +
        ' covered a strict subset of the expected participants, so its passes cannot verify a project-wide check.',
    };
  }
  return { eligible: true };
}

/**
 * Strict ingress helper for a caller that prefers to refuse contradictory evidence at its
 * boundary (for example apps/server before persisting a runner report) instead of
 * receiving a non-authoritative diagnostic from classify().
 */
export function assertConsistentEvidence(evidence: CheckExecutionEvidence, path: string): void {
  const problems = evidenceProblems(evidence);
  if (problems.length === 0) return;
  throw new AnalysisInputError(problems[0].code, path, problems[0].detail);
}
