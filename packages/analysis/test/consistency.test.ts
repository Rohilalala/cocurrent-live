/**
 * P1 regression: only a self-consistent, completed, fully covering candidate may verify a
 * check. Every case here goes through parseCandidateInputs before classify, which is how
 * the coordinator reproduced the defect.
 *
 * The refusal CODES changed with the shared adoption, because the shared
 * `executionEvidenceProblems` now owns the rules this file used to duplicate. Each case
 * below records the original local code beside the shared one that replaced it, so the
 * deletion in src/consistency.ts is auditable: the behaviour is asserted here, not assumed.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.js';
import { reconcileFindings } from '../src/findings.js';
import { AnalysisInputError, parseCandidateInputs } from '../src/input.js';
import { assertConsistentEvidence, evidenceAuthority, evidenceProblems } from '../src/consistency.js';
import type { CandidateStatus, CheckOutcome, CheckProfile } from '../src/types.js';
import {
  approvedGraph,
  evidenceFor,
  inputs,
  jobFor,
  scope,
  snapshot,
  TEST_PROFILE,
  TWO_CHECK_PROFILE,
} from './helpers.js';
import { checkProfileDigest } from '@cocurrent/contracts';

const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**'])];
const snapshots = [snapshot('s1', ['apps/frontend/account/form.ts'])];
const job = jobFor(snapshots);

function check(result: CheckOutcome['result'], exitCode: number | null, checkId = 'check.email'): CheckOutcome {
  return {
    checkId,
    acceptanceIds: checkId === 'check.ui' ? ['ac.ui'] : ['ac.email'],
    exitCode,
    result,
    evidenceRef: 'runner://candidate/x/' + checkId + '/attempt-1',
  };
}

function run(
  checks: CheckOutcome[],
  status: CandidateStatus,
  excludedSessions: string[] = [],
  profile: CheckProfile = TEST_PROFILE,
) {
  const activeJob = profile === TEST_PROFILE ? job : jobFor(snapshots, { checkProfileDigest: checkProfileDigest(profile) });
  const evidence = evidenceFor(activeJob, checks, { status, excludedSessions });
  const parsed = parseCandidateInputs(
    JSON.parse(
      JSON.stringify(inputs(scopes, snapshots, [evidence], { job: activeJob, approvedProfile: profile })),
    ) as unknown,
  );
  return classify(parsed, approvedGraph());
}

test('P1 case 1: a pass claimed with a non-zero exit verifies nothing', () => {
  const result = run([check('passed', 1)], 'passed');
  assert.deepEqual(result.verifiedCheckIds, []);
  assert.equal(result.rejectedEvidence.length, 1);
  assert.equal(result.rejectedEvidence[0]!.code, 'INCONSISTENT_EVIDENCE');
  // was CHECK_PASSED_WITH_NONZERO_EXIT
  assert.match(result.rejectedEvidence[0]!.detail, /PASSED_WITHOUT_ZERO_EXIT/);
  const diagnostic = result.findings.filter((finding) => finding.id.startsWith('coverage.inconsistent.'));
  assert.equal(diagnostic.length, 1);
  assert.equal(diagnostic[0]!.severity, 'blocking');
  assert.match(diagnostic[0]!.summary, /not authoritative, verifies no check and resolves no finding/);
});

test('P1 case 2: a pass claimed without an exit code verifies nothing', () => {
  const result = run([check('passed', null)], 'passed');
  assert.deepEqual(result.verifiedCheckIds, []);
  // was CHECK_PASSED_WITHOUT_EXIT
  assert.match(result.rejectedEvidence[0]!.detail, /PASSED_WITHOUT_ZERO_EXIT/);
});

test('P1 case 3: a queued candidate cannot assert a completed check', () => {
  const result = run([check('passed', 0)], 'queued');
  assert.deepEqual(result.verifiedCheckIds, []);
  // was PRE_EXECUTION_WITH_COMPLETED_CHECK
  assert.match(result.rejectedEvidence[0]!.detail, /COMPLETED_CHECK_BEFORE_EXECUTION/);
  assert.equal(
    result.findings.some((finding) => finding.category === 'test'),
    false,
  );
});

test('every pre-execution status refuses completed check outcomes', () => {
  for (const status of ['queued', 'assembling', 'setup_required', 'conflict'] as CandidateStatus[]) {
    const passing = run([check('passed', 0)], status);
    assert.deepEqual(passing.verifiedCheckIds, [], status + ' must verify nothing');
    assert.equal(passing.rejectedEvidence[0]!.code, 'INCONSISTENT_EVIDENCE', status);
    const failing = run([check('failed', 1)], status);
    assert.equal(failing.rejectedEvidence[0]!.code, 'INCONSISTENT_EVIDENCE', status);
    assert.equal(
      failing.findings.some((finding) => finding.category === 'test'),
      false,
      status,
    );
  }
});

test('an in-flight, cancelled or superseded attempt is not a result', () => {
  for (const status of ['checking', 'cancelled', 'superseded'] as CandidateStatus[]) {
    const result = run([check('passed', 0)], status);
    assert.deepEqual(result.verifiedCheckIds, [], status);
    assert.deepEqual(result.coveredAcceptanceIds, [], status);
    assert.equal(result.rejectedEvidence[0]!.code, 'NON_FINAL_STATUS', status);
    assert.equal(evidenceAuthority(evidenceFor(job, [check('passed', 0)], { status })), 'non_final');
    assert.equal(
      result.findings.some((finding) => finding.category === 'test'),
      false,
      status,
    );
  }
});

test('a genuine completed pass still verifies its check', () => {
  const result = run([check('passed', 0)], 'passed');
  assert.deepEqual(result.verifiedCheckIds, ['check.email']);
  assert.deepEqual(result.coveredAcceptanceIds, ['ac.email']);
  assert.deepEqual(result.rejectedEvidence, []);
  assert.deepEqual(result.findings, []);
});

test('a genuine failed check is still blocking evidence', () => {
  const result = run([check('failed', 1)], 'failed');
  assert.deepEqual(result.verifiedCheckIds, []);
  assert.deepEqual(result.rejectedEvidence, []);
  const failure = result.findings.filter((finding) => finding.category === 'test');
  assert.equal(failure.length, 1);
  assert.equal(failure[0]!.severity, 'blocking');
});

test('a failed candidate may legitimately carry a passed check beside the failed one', () => {
  const result = run([check('passed', 0, 'check.ui'), check('failed', 1)], 'failed', [], TWO_CHECK_PROFILE);
  assert.deepEqual(result.rejectedEvidence, []);
  assert.deepEqual(result.verifiedCheckIds, ['check.ui']);
  // The asymmetry both packages agree on: a failed candidate still contributes the
  // coverage of the checks that genuinely passed at their approved scope.
  assert.deepEqual(result.coveredAcceptanceIds, ['ac.ui']);
  const failure = result.findings.filter((finding) => finding.category === 'test');
  assert.equal(failure.length, 1);
  assert.equal(failure[0]!.affectedIds.includes('check.email'), true);
});

test('not_run stays a coverage gap and verifies nothing', () => {
  const result = run([check('not_run', null)], 'setup_required');
  assert.deepEqual(result.verifiedCheckIds, []);
  assert.deepEqual(
    result.rejectedEvidence.map((item) => item.code),
    ['NON_FINAL_STATUS'],
  );
  const coverage = result.findings.filter((finding) => finding.category === 'coverage');
  assert.ok(coverage.some((finding) => /has no current evidence/.test(finding.summary)));
});

test('a not_run outcome that reports an exit code is contradictory', () => {
  const result = run([check('not_run', 0)], 'setup_required');
  // was CHECK_NOT_RUN_WITH_EXIT
  assert.match(result.rejectedEvidence[0]!.detail, /NOT_RUN_WITH_EXIT/);
  assert.deepEqual(result.verifiedCheckIds, []);
});

test('a failure claimed with exit 0 and a duplicated check id are contradictions', () => {
  const zeroExit = evidenceFor(job, [check('failed', 0)], { status: 'failed' });
  // was CHECK_FAILED_WITH_ZERO_EXIT
  assert.equal(
    evidenceProblems(zeroExit, job, TEST_PROFILE).some((problem) => problem.code === 'FAILED_WITH_ZERO_EXIT'),
    true,
  );
  const duplicated = evidenceFor(job, [check('passed', 0), check('passed', 0)], { status: 'passed' });
  // was CHECK_DUPLICATE_ID
  assert.equal(
    evidenceProblems(duplicated, job, TEST_PROFILE).some((problem) => problem.code === 'DUPLICATE_CHECK'),
    true,
  );
});

test('a candidate status that contradicts its own checks is refused', () => {
  assert.deepEqual(run([check('failed', 1)], 'passed').verifiedCheckIds, []);
  // was STATUS_PASSED_WITH_FAILED_CHECK
  assert.match(run([check('failed', 1)], 'passed').rejectedEvidence[0]!.detail, /PASSED_WITHOUT_FULL_COVERAGE/);
  // retained locally: stricter than upstream, which an empty profile satisfies vacuously
  assert.match(run([check('not_run', null)], 'passed').rejectedEvidence[0]!.detail, /STATUS_PASSED_WITHOUT_PASSED_CHECK/);
  // was STATUS_FAILED_WITHOUT_FAILED_CHECK
  assert.match(run([check('passed', 0)], 'failed').rejectedEvidence[0]!.detail, /FAILED_WITHOUT_A_FAILURE/);
  // was STATUS_PASSED_WITH_EXCLUDED_SESSIONS
  assert.match(
    run([check('passed', 0)], 'passed', ['s9']).rejectedEvidence[0]!.detail,
    /PASSED_WITH_EXCLUDED_PARTICIPANTS/,
  );
  // retained locally: not covered upstream at all
  assert.match(run([check('passed', 0)], 'incomplete').rejectedEvidence[0]!.detail, /INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS/);
});

test('invalid evidence reaches neither verifiedCheckIds nor reconcileFindings', () => {
  const failed = run([check('failed', 1)], 'failed');
  const failure = failed.findings.find((finding) => finding.category === 'test');
  assert.ok(failure);
  const bogus = run([check('passed', 1)], 'passed');
  const merged = reconcileFindings(failed.findings, bogus.findings, {
    atRevision: bogus.specRevision,
    clearances: [],
    persistedVersions: { [failure.id]: 1 },
    currentCandidateDigest: evidenceFor(job, [check('passed', 1)], { status: 'passed' }).candidateDigest,
    currentAttemptId: 'attempt.1',
    currentOrdinal: 2,
  });
  const carried = merged.findings.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.notEqual(carried.state, 'resolved', 'contradictory evidence must never resolve a failure');
  assert.equal(carried.state, 'historical');
});

test('a strict caller can refuse contradictory evidence at its own boundary', () => {
  const bad = evidenceFor(job, [check('passed', 1)], { status: 'passed' });
  assert.throws(
    () => assertConsistentEvidence(bad, job, TEST_PROFILE, '/evidence/0'),
    (error: unknown) => {
      assert.ok(error instanceof AnalysisInputError);
      assert.equal(error.code, 'PASSED_WITHOUT_ZERO_EXIT');
      assert.equal(error.path, '/evidence/0');
      return true;
    },
  );
  const good = evidenceFor(job, [check('passed', 0)], { status: 'passed' });
  assert.doesNotThrow(() => assertConsistentEvidence(good, job, TEST_PROFILE, '/evidence/0'));
});

/**
 * Conformance gate `identity.unchecked-runner-image`, now EXECUTED rather than pending.
 *
 * The previous behaviour was to disclose an uncompared runner image through
 * `identityGaps`, because the caller supplied only an optional digest string. The resolved
 * job carries the approved image identity, so the comparison is made by the shared
 * `executedImageMatchesApproved` and there is nothing left to disclose.
 */
test('the approved runner image is compared, not disclosed as an unchecked gap', () => {
  const open = run([check('passed', 0)], 'passed');
  assert.deepEqual(open.identityGaps, [], 'the image and ordering gates are enforced, so no gap remains');
  assert.deepEqual(open.verifiedCheckIds, ['check.email']);

  const evidence = evidenceFor(job, [check('passed', 0)], { status: 'passed' });
  const wrongImage = classify(
    inputs(scopes, snapshots, [{ ...evidence, executedImageDigest: 'sha256:' + 'e'.repeat(64) }]),
    approvedGraph(),
  );
  assert.deepEqual(wrongImage.verifiedCheckIds, []);
  assert.deepEqual(
    wrongImage.ignoredEvidence.map((item) => item.reason),
    ['RUNNER_IMAGE_MISMATCH'],
  );

  // A mutable tag is not an identity, and is refused as such rather than compared.
  const mutable = classify(
    inputs(scopes, snapshots, [{ ...evidence, executedImageDigest: 'runner:latest' }], {
      job: jobFor(snapshots, { runnerImageDigest: 'runner:latest' }),
    }),
    approvedGraph(),
  );
  assert.deepEqual(
    mutable.ignoredEvidence.map((item) => item.reason),
    ['RUNNER_IMAGE_MISMATCH'],
  );
  assert.match(mutable.ignoredEvidence[0]!.detail, /MUTABLE_IMAGE_REFERENCE/);
});

/**
 * Synthetic malformed identity, not a valid two-session example.
 *
 * The second snapshot below is given the first snapshot's manifestHash by hand. Real
 * sessions cannot do that: docs/SNAPSHOTS.md hashes the whole canonical manifest excluding
 * only manifestHash, and that pre-image includes sessionId, so two sessions with identical
 * files still hash differently (see fixtures/manifest-identity and
 * test/manifest-identity.test.ts). Equal digests from distinct sessions would be a SHA-256
 * collision.
 *
 * The assertion that survives is narrow and still worth keeping: analysis must not
 * deduplicate the expected manifest list, because collapsing a repeated digest would let a
 * candidate covering one participant look like it covered two. This proves nothing about
 * upstream rejection of such input; packages/analysis implements no snapshot admission and
 * no ingress manifest verification.
 */
test('a repeated manifest digest is not collapsed into one covered manifest', () => {
  const shared = snapshot('session.one', ['apps/frontend/a.ts']).manifestHash;
  const malformed = [
    snapshot('session.one', ['apps/frontend/a.ts']),
    snapshot('session.two', ['apps/frontend/a.ts'], { manifestHash: shared }),
  ];
  // Evidence produced for a ONE-participant candidate, offered against a two-participant
  // selection whose second manifest repeats the first.
  const partial = evidenceFor(jobFor([malformed[0]!]), [check('passed', 0)], { status: 'passed' });
  const result = classify(
    inputs(
      [scope('session.one', ['task.ui'], ['apps/frontend/**']), scope('session.two', ['task.ui'], ['apps/frontend/**'])],
      malformed,
      [partial],
    ),
    approvedGraph(),
  );
  assert.deepEqual(result.verifiedCheckIds, [], 'one manifest cannot stand in for two participants');
  assert.deepEqual(
    result.ignoredEvidence.map((item) => item.reason),
    ['SNAPSHOT_SET_MISMATCH'],
  );
});
