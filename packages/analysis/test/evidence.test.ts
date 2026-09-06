import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.ts';
import { reconcileFindings } from '../src/findings.ts';
import { evidenceCurrency } from '../src/evidence.ts';
import type { CheckOutcome, Finding } from '../src/types.ts';
import { approvedGraph, evidenceFor, inputs, scope, snapshot, EPOCH, PROFILE_DIGEST, REVISION } from './helpers.ts';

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
const after = [before[0], snapshot('s2', ['apps/backend/account/api.ts', 'apps/backend/account/store.ts'])];

function testFinding(findings: Finding[]): Finding {
  const matched = findings.filter((finding) => finding.category === 'test');
  assert.equal(matched.length, 1, 'expected one executed-check finding');
  return matched[0];
}

test('an executed failing check becomes blocking evidence bound to its candidate', () => {
  const result = classify(inputs(scopes, before, [evidenceFor('c1', before, FAILED)]), approvedGraph());
  const finding = testFinding(result.findings);
  assert.equal(finding.severity, 'blocking');
  assert.equal(finding.candidateId, 'c1');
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
  assert.equal(risk[0].severity, 'warning');
  assert.equal(risk[0].candidateId, null);
  assert.deepEqual(risk[0].evidenceRefs, []);

  const executed = classify(inputs(scopes, before, [evidenceFor('c1', before, FAILED)]), approvedGraph());
  assert.equal(testFinding(executed.findings).severity, 'blocking');
});

test('evidence stops being current as soon as any covered source changes', () => {
  const stale = evidenceFor('c0', before, PASSED);
  const currency = evidenceCurrency(stale, {
    epochId: EPOCH,
    specRevision: REVISION,
    activeCheckProfileDigest: PROFILE_DIGEST,
    snapshots: after,
  });
  assert.equal(currency.current, false);
  if (currency.current) throw new Error('unreachable');
  assert.equal(currency.reason, 'SNAPSHOT_SET_MISMATCH');
});

test('older revision, other epoch and other profile digest are all refused', () => {
  const context = {
    epochId: EPOCH,
    specRevision: REVISION,
    activeCheckProfileDigest: PROFILE_DIGEST,
    snapshots: before,
  };
  const cases: [string, ReturnType<typeof evidenceFor>][] = [
    ['SPEC_REVISION_MISMATCH', evidenceFor('c2', before, PASSED, { specRevision: REVISION - 1 })],
    ['EPOCH_MISMATCH', evidenceFor('c3', before, PASSED, { epochId: 'epoch-0' })],
    ['PROFILE_DIGEST_MISMATCH', evidenceFor('c4', before, PASSED, { checkProfileDigest: 'b'.repeat(64) })],
  ];
  for (const [expected, evidence] of cases) {
    const currency = evidenceCurrency(evidence, context);
    assert.equal(currency.current, false, expected);
    if (currency.current) throw new Error('unreachable');
    assert.equal(currency.reason, expected);
  }
});

test('with no approved check profile no executed result can be current', () => {
  const currency = evidenceCurrency(evidenceFor('c5', before, PASSED), {
    epochId: EPOCH,
    specRevision: REVISION,
    activeCheckProfileDigest: null,
    snapshots: before,
  });
  assert.equal(currency.current, false);
  if (currency.current) throw new Error('unreachable');
  assert.equal(currency.reason, 'PROFILE_DIGEST_MISMATCH');
});

test('a stale pass arriving late cannot resolve the current failure', () => {
  const first = classify(inputs(scopes, before, [evidenceFor('c1', before, FAILED)]), approvedGraph());
  const failure = testFinding(first.findings);

  const latePass = evidenceFor('c0', before, PASSED);
  const second = classify(inputs(scopes, after, [latePass]), approvedGraph());
  assert.deepEqual(second.verifiedCheckIds, []);
  assert.deepEqual(second.ignoredEvidence, [
    {
      candidateId: 'c0',
      reason: 'SNAPSHOT_SET_MISMATCH',
      detail: second.ignoredEvidence[0]?.detail ?? '',
    },
  ]);
  assert.match(second.ignoredEvidence[0].detail, /saved source changed after the run/);

  const merged = reconcileFindings(first.findings, second.findings, {
    atRevision: second.specRevision,
    verifiedCheckIds: second.verifiedCheckIds,
  });
  const carried = merged.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.equal(carried.state, 'historical', 'a superseded failure is historical, never resolved');
  assert.equal(merged.some((finding) => finding.category === 'test' && finding.state === 'open'), false);
  assert.equal(merged.some((finding) => finding.state === 'resolved'), false);
});

test('only a current passing candidate resolves an executed-check finding', () => {
  const first = classify(inputs(scopes, before, [evidenceFor('c1', before, FAILED)]), approvedGraph());
  const fixed = classify(inputs(scopes, after, [evidenceFor('c2', after, PASSED)]), approvedGraph());
  assert.deepEqual(fixed.verifiedCheckIds, ['check.email']);
  const merged = reconcileFindings(first.findings, fixed.findings, {
    atRevision: fixed.specRevision,
    verifiedCheckIds: fixed.verifiedCheckIds,
  });
  const carried = merged.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'resolved');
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
    verifiedCheckIds: [],
  });
  const carried = merged.find((finding) => finding.id === overlap.id);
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
    inputs(scopes, before, [evidenceFor('c6', before, notRun, { status: 'setup_required' })]),
    approvedGraph(),
  );
  const coverage = result.findings.filter((finding) => finding.category === 'coverage');
  assert.equal(coverage.length, 2, 'setup_required and the missing check are both visible');
  assert.equal(result.verifiedCheckIds.length, 0);
  assert.ok(coverage.every((finding) => finding.severity === 'warning'));
  assert.ok(coverage.some((finding) => /has no current evidence/.test(finding.summary)));
});

test('an excluded participant blocks any project wide claim', () => {
  const result = classify(
    inputs(scopes, before, [
      evidenceFor('c7', before, PASSED, { status: 'incomplete', excludedSessions: ['s3'] }),
    ]),
    approvedGraph(),
  );
  const coverage = result.findings.filter((finding) => finding.id.startsWith('coverage.excluded.'));
  assert.equal(coverage.length, 1);
  assert.match(coverage[0].summary, /cannot be shown as a project-wide result/);
  assert.deepEqual(result.verifiedCheckIds, [], 'a subset of participants cannot verify a project-wide check');
  assert.deepEqual(result.rejectedEvidence, [
    { candidateId: 'c7', code: 'COVERAGE_LIMITED', detail: result.rejectedEvidence[0]?.detail ?? '' },
  ]);
  assert.match(result.rejectedEvidence[0].detail, /strict subset of the expected participants/);
});

test('a textual assembly conflict is reported as assembly, not as a test failure', () => {
  const result = classify(
    inputs(scopes, before, [evidenceFor('c8', before, [], { status: 'conflict' })]),
    approvedGraph(),
  );
  const assembly = result.findings.filter((finding) => finding.category === 'assembly');
  assert.equal(assembly.length, 1);
  assert.equal(assembly[0].severity, 'blocking');
  assert.equal(assembly[0].candidateId, 'c8');
  assert.equal(result.findings.some((finding) => finding.category === 'test'), false);
});
