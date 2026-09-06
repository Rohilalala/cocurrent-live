import { test } from 'vitest';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.js';
import { candidateRef, reconcileFindings } from '../src/findings.js';
import { evidenceCurrency } from '../src/evidence.js';
import type { CheckOutcome, Finding } from '../src/types.js';
import {
  approvedClearances,
  approvedGraph,
  evidenceFor,
  inputs,
  jobFor,
  scope,
  snapshot,
  EPOCH,
  REVISION,
  TEST_PROFILE,
} from './helpers.js';

const FAILED: CheckOutcome[] = [
  {
    checkId: 'check.email',
    acceptanceIds: ['ac.email'],
    exitCode: 1,
    result: 'failed',
    evidenceRef: 'runner://candidate/c1/check.email/attempt-1',
  },
];

const PASSED: CheckOutcome[] = [
  {
    checkId: 'check.email',
    acceptanceIds: ['ac.email'],
    exitCode: 0,
    result: 'passed',
    evidenceRef: 'runner://candidate/c0/check.email/attempt-1',
  },
];

const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/backend/**'])];
const before = [snapshot('s1', ['apps/frontend/account/form.ts']), snapshot('s2', ['apps/backend/account/api.ts'])];
const after = [before[0]!, snapshot('s2', ['apps/backend/account/api.ts', 'apps/backend/account/store.ts'])];

const beforeJob = jobFor(before);
const afterJob = jobFor(after);

function testFinding(findings: Finding[]): Finding {
  const matched = findings.filter((finding) => finding.category === 'test');
  assert.equal(matched.length, 1, 'expected one executed-check finding');
  return matched[0]!;
}

test('an executed failing check becomes blocking evidence bound to its candidate', () => {
  const result = classify(inputs(scopes, before, [evidenceFor(beforeJob, FAILED)]), approvedGraph());
  const finding = testFinding(result.findings);
  assert.equal(finding.severity, 'blocking');
  // The candidate is now identified by its DIGEST, computed by the shared helper from the
  // resolved job, instead of by a caller-chosen opaque label such as 'c1'.
  assert.equal(finding.candidateId, candidateRef(evidenceFor(beforeJob, FAILED).candidateDigest));
  assert.deepEqual(finding.evidenceRefs, ['runner://candidate/c1/check.email/attempt-1']);
  assert.deepEqual(finding.affectedIds, ['ac.email', 'check.email']);
  assert.equal(finding.revision, REVISION);
  assert.match(finding.summary, /failed with exit 1/);
  assert.deepEqual(result.verifiedCheckIds, []);
  assert.deepEqual(result.ignoredEvidence, []);
});

test('a risk and an executed result are different levels of evidence', () => {
  const risky = classify(
    inputs([scope('s2', ['task.api'], ['contracts/account.json'])], [snapshot('s2', ['contracts/account.json'])]),
    approvedGraph(),
  );
  const risk = risky.findings.filter((finding) => finding.category === 'contract');
  assert.equal(risk.length, 1);
  assert.equal(risk[0]!.severity, 'warning');
  assert.equal(risk[0]!.candidateId, null);
  assert.deepEqual(risk[0]!.evidenceRefs, []);

  const executed = classify(inputs(scopes, before, [evidenceFor(beforeJob, FAILED)]), approvedGraph());
  assert.equal(testFinding(executed.findings).severity, 'blocking');
});

test('evidence stops being current as soon as any covered source changes', () => {
  const stale = evidenceFor(beforeJob, PASSED);
  const currency = evidenceCurrency(stale, {
    epochId: EPOCH,
    specRevision: REVISION,
    job: beforeJob,
    approvedProfile: TEST_PROFILE,
    snapshots: after,
  });
  assert.equal(currency.current, false);
  if (currency.current) throw new Error('unreachable');
  // Strengthened: the refusal now names WHICH session moved, because the comparison
  // preserves the session-to-snapshot association instead of comparing a bag of hashes.
  assert.equal(currency.reason, 'PARTICIPANT_SNAPSHOT_MISMATCH');
  assert.match(currency.detail, /s2/);
  assert.match(currency.detail, /saved source after this candidate was built/);
});

test('a record covering the wrong manifest set is refused as a set mismatch', () => {
  const wrongSet = evidenceFor(beforeJob, PASSED, { snapshotHashes: ['a'.repeat(64)] });
  const currency = evidenceCurrency(wrongSet, {
    epochId: EPOCH,
    specRevision: REVISION,
    job: beforeJob,
    approvedProfile: TEST_PROFILE,
    snapshots: before,
  });
  assert.equal(currency.current, false);
  if (currency.current) throw new Error('unreachable');
  assert.equal(currency.reason, 'SNAPSHOT_SET_MISMATCH');
});

test('older revision, other epoch and other profile digest are all refused', () => {
  const context = {
    epochId: EPOCH,
    specRevision: REVISION,
    job: beforeJob,
    approvedProfile: TEST_PROFILE,
    snapshots: before,
  };
  const cases: [string, ReturnType<typeof evidenceFor>][] = [
    ['SPEC_REVISION_MISMATCH', evidenceFor(beforeJob, PASSED, { specRevision: REVISION - 1 })],
    ['EPOCH_MISMATCH', evidenceFor(beforeJob, PASSED, { epochId: 'epoch-0' })],
    ['PROFILE_DIGEST_MISMATCH', evidenceFor(beforeJob, PASSED, { checkProfileDigest: 'b'.repeat(64) })],
  ];
  for (const [expected, evidence] of cases) {
    const currency = evidenceCurrency(evidence, context);
    assert.equal(currency.current, false, expected);
    if (currency.current) throw new Error('unreachable');
    assert.equal(currency.reason, expected);
  }
});

test('with no approved check profile no executed result can be current', () => {
  const currency = evidenceCurrency(evidenceFor(beforeJob, PASSED), {
    epochId: EPOCH,
    specRevision: REVISION,
    job: beforeJob,
    approvedProfile: null,
    snapshots: before,
  });
  assert.equal(currency.current, false);
  if (currency.current) throw new Error('unreachable');
  // An unresolved profile is now a NAMED gap rather than a digest comparison against null.
  assert.equal(currency.reason, 'IDENTITY_UNRESOLVED');
  assert.match(currency.detail, /no approved check profile/);
});

test('a stale pass arriving late cannot resolve the current failure', () => {
  const first = classify(inputs(scopes, before, [evidenceFor(beforeJob, FAILED)]), approvedGraph());
  const failure = testFinding(first.findings);

  const latePass = evidenceFor(beforeJob, PASSED);
  const second = classify(inputs(scopes, after, [latePass]), approvedGraph());
  assert.deepEqual(second.verifiedCheckIds, []);
  assert.deepEqual(second.ignoredEvidence, [
    {
      candidateDigest: latePass.candidateDigest,
      attemptId: latePass.attemptId,
      // The CURRENT job is resolved from the current snapshots, so the stale attempt is
      // refused for covering a different selection than the candidate it claims. The
      // participant-association refusal is the other direction, exercised directly
      // against `evidenceCurrency` above.
      reason: 'SNAPSHOT_SET_MISMATCH',
      detail: second.ignoredEvidence[0]?.detail ?? '',
    },
  ]);
  assert.match(second.ignoredEvidence[0]!.detail, /saved source changed after the run/);

  const merged = reconcileFindings(first.findings, second.findings, {
    atRevision: second.specRevision,
    clearances: [],
    persistedVersions: { [failure.id]: 1 },
    currentCandidateDigest: latePass.candidateDigest,
    currentAttemptId: latePass.attemptId,
    currentOrdinal: 2,
  });
  const carried = merged.findings.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.equal(carried.state, 'historical', 'a superseded failure is historical, never resolved');
  assert.equal(
    merged.findings.some((finding) => finding.category === 'test' && finding.state === 'open'),
    false,
  );
  assert.equal(
    merged.findings.some((finding) => finding.state === 'resolved'),
    false,
  );
});

test('only a current passing candidate with an approved per-failure clearance resolves it', () => {
  const first = classify(inputs(scopes, before, [evidenceFor(beforeJob, FAILED)]), approvedGraph());
  const failure = testFinding(first.findings);

  const fix = evidenceFor(afterJob, PASSED, { attemptId: 'attempt.2' });
  const fixed = classify(inputs(scopes, after, [fix]), approvedGraph());
  assert.deepEqual(fixed.verifiedCheckIds, ['check.email']);
  assert.deepEqual(fixed.coveredAcceptanceIds, ['ac.email']);

  // The clearance comes from the SHARED decision, one record per persisted failure.
  const match = approvedClearances({
    job: afterJob,
    profile: TEST_PROFILE,
    evidence: fix,
    failures: [
      { findingId: failure.id, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
    ],
  });
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  assert.equal(match.approved.length, 1, match.records[0]?.reasons.map((r) => r.code).join(', '));

  const merged = reconcileFindings(first.findings, fixed.findings, {
    atRevision: fixed.specRevision,
    clearances: match.approved,
    persistedVersions: { [failure.id]: 1 },
    currentCandidateDigest: fix.candidateDigest,
    currentAttemptId: fix.attemptId,
    currentOrdinal: 2,
  });
  const carried = merged.findings.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'resolved');
  assert.deepEqual(merged.refusedClearances, []);
});

test('the same pass without a clearance record leaves the failure standing', () => {
  const first = classify(inputs(scopes, before, [evidenceFor(beforeJob, FAILED)]), approvedGraph());
  const failure = testFinding(first.findings);
  const fix = evidenceFor(afterJob, PASSED, { attemptId: 'attempt.2' });
  const fixed = classify(inputs(scopes, after, [fix]), approvedGraph());

  // Exactly the input the OLD interface would have accepted: the check id is verified.
  assert.deepEqual(fixed.verifiedCheckIds, ['check.email']);
  const merged = reconcileFindings(first.findings, fixed.findings, {
    atRevision: fixed.specRevision,
    clearances: [],
    persistedVersions: { [failure.id]: 1 },
    currentCandidateDigest: fix.candidateDigest,
    currentAttemptId: fix.attemptId,
    currentOrdinal: 2,
  });
  const carried = merged.findings.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.equal(carried.state, 'historical', 'a verified check id is not authority to clear a persisted failure');
});

test('a recomputation at an older revision cannot clear a newer risk', () => {
  const newer = classify(
    inputs(
      [
        scope('s1', ['task.ui'], ['apps/frontend/**'], { expectedSpecRevision: REVISION + 1 }),
        scope('s2', ['task.api'], ['apps/frontend/**'], { expectedSpecRevision: REVISION + 1 }),
      ],
      [],
    ),
    approvedGraph(REVISION + 1),
  );
  const overlap = newer.findings.find((finding) => finding.id.startsWith('scope.overlap.'));
  assert.ok(overlap);
  assert.equal(overlap.revision, REVISION + 1);

  const older = classify(inputs([scope('s1', ['task.ui'], ['apps/frontend/**'])], []), approvedGraph(REVISION));
  const merged = reconcileFindings(newer.findings, older.findings, {
    atRevision: older.specRevision,
    clearances: [],
    persistedVersions: {},
    currentCandidateDigest: 'a'.repeat(64),
    currentAttemptId: 'attempt.none',
    currentOrdinal: 1,
  });
  const carried = merged.findings.find((finding) => finding.id === overlap.id);
  assert.ok(carried);
  assert.equal(carried.state, 'open');
  assert.equal(carried.revision, REVISION + 1);
});

test('a check that never executed is a coverage gap, not a pass', () => {
  const notRun: CheckOutcome[] = [
    {
      checkId: 'check.email',
      acceptanceIds: ['ac.email'],
      exitCode: null,
      result: 'not_run',
      evidenceRef: 'runner://candidate/c6/check.email/setup',
    },
  ];
  const result = classify(
    inputs(scopes, before, [evidenceFor(beforeJob, notRun, { status: 'setup_required' })]),
    approvedGraph(),
  );
  const coverage = result.findings.filter((finding) => finding.category === 'coverage');
  assert.equal(coverage.length, 2, 'setup_required and the missing check are both visible');
  assert.equal(result.verifiedCheckIds.length, 0);
  assert.deepEqual(result.coveredAcceptanceIds, []);
  assert.ok(coverage.every((finding) => finding.severity === 'warning'));
  assert.ok(coverage.some((finding) => /has no current evidence/.test(finding.summary)));
});

test('an excluded participant blocks any project wide claim', () => {
  const evidence = evidenceFor(beforeJob, PASSED, { status: 'incomplete', excludedSessions: ['s3'] });
  const result = classify(inputs(scopes, before, [evidence]), approvedGraph());
  const coverage = result.findings.filter((finding) => finding.id.startsWith('coverage.excluded.'));
  assert.equal(coverage.length, 1);
  assert.match(coverage[0]!.summary, /cannot be shown as a project-wide result/);
  assert.deepEqual(result.verifiedCheckIds, [], 'a subset of participants cannot verify a project-wide check');
  // The decided distinction: the observation is REAL and reported, and it earns no
  // authoritative coverage.
  assert.deepEqual(result.observedPassedAcceptanceIds, ['ac.email']);
  assert.deepEqual(result.coveredAcceptanceIds, []);
  assert.deepEqual(result.rejectedEvidence, [
    {
      candidateDigest: evidence.candidateDigest,
      attemptId: evidence.attemptId,
      code: 'COVERAGE_LIMITED',
      detail: result.rejectedEvidence[0]?.detail ?? '',
    },
  ]);
  assert.match(result.rejectedEvidence[0]!.detail, /strict subset of the expected participants/);
});

test('a textual assembly conflict is reported as assembly, not as a test failure', () => {
  const evidence = evidenceFor(beforeJob, [], { status: 'conflict' });
  const result = classify(inputs(scopes, before, [evidence]), approvedGraph());
  const assembly = result.findings.filter((finding) => finding.category === 'assembly');
  assert.equal(assembly.length, 1);
  assert.equal(assembly[0]!.severity, 'blocking');
  assert.equal(assembly[0]!.candidateId, candidateRef(evidence.candidateDigest));
  assert.equal(
    result.findings.some((finding) => finding.category === 'test'),
    false,
  );
});
