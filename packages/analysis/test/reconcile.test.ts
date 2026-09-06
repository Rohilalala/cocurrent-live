/**
 * P2 regression: an observation made against an older approved revision must not replace,
 * resolve or downgrade a newer record. Each revision below gets its own scopes, snapshot
 * revision, distinct synthetic manifest hash and evidence bound to that same revision.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.ts';
import { reconcileFindings } from '../src/findings.ts';
import type { AnalysisResult, CheckOutcome, Finding } from '../src/types.ts';
import { approvedGraph, digest, evidenceFor, inputs, scope, snapshot } from './helpers.ts';

function outcome(result: CheckOutcome['result'], exitCode: number | null): CheckOutcome[] {
  return [
    {
      checkId: 'check.email',
      acceptanceIds: ['ac.email'],
      exitCode,
      result,
      evidenceRef: 'runner://check.email/attempt-1',
    },
  ];
}

/** One coherent observation of the project at a given approved revision. */
function observe(revision: number, checks: CheckOutcome[] | null, candidateId: string): AnalysisResult {
  const snapshots = [
    snapshot('s1', ['apps/frontend/account/form.ts'], {
      specRevision: revision,
      manifestHash: digest('s1@' + String(revision) + '@' + candidateId),
    }),
  ];
  const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**'], { expectedSpecRevision: revision })];
  const evidence =
    checks === null
      ? []
      : [
          evidenceFor(candidateId, snapshots, checks, {
            specRevision: revision,
            status: checks.some((check) => check.result === 'failed') ? 'failed' : 'passed',
          }),
        ];
  return classify(inputs(scopes, snapshots, evidence), approvedGraph(revision));
}

function testFinding(result: AnalysisResult): Finding {
  const matched = result.findings.filter((finding) => finding.category === 'test');
  assert.equal(matched.length, 1, 'expected exactly one executed-check finding');
  return matched[0];
}

test('P2 case 1: an older valid pass cannot resolve a newer failure', () => {
  const newerFailure = observe(4, outcome('failed', 1), 'c-rev4');
  const failure = testFinding(newerFailure);
  assert.equal(failure.revision, 4);

  const olderPass = observe(3, outcome('passed', 0), 'c-rev3');
  assert.deepEqual(olderPass.verifiedCheckIds, ['check.email']);

  const merged = reconcileFindings(newerFailure.findings, olderPass.findings, {
    atRevision: olderPass.specRevision,
    verifiedCheckIds: olderPass.verifiedCheckIds,
  });
  const carried = merged.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.equal(carried.state, 'open', 'a revision-3 pass says nothing about a revision-4 failure');
  assert.equal(carried.revision, 4);
});

test('P2 case 2: an older record with the same stable id cannot downgrade the newer one', () => {
  const newerFailure = observe(4, outcome('failed', 1), 'c-rev4');
  const olderFailure = observe(3, outcome('failed', 1), 'c-rev3');
  const newer = testFinding(newerFailure);
  const older = testFinding(olderFailure);
  assert.equal(newer.id, older.id, 'the identifier is intentionally stable across revisions');

  const merged = reconcileFindings(newerFailure.findings, olderFailure.findings, {
    atRevision: olderFailure.specRevision,
    verifiedCheckIds: olderFailure.verifiedCheckIds,
  });
  const carried = merged.filter((finding) => finding.id === newer.id);
  assert.equal(carried.length, 1, 'a stable identifier must not appear twice');
  assert.equal(carried[0].revision, 4, 'the newer record is kept, not overwritten by the older one');
  assert.equal(carried[0].state, 'open');
});

test('control: a current pass at the same revision still resolves the failure', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const fixed = observe(4, outcome('passed', 0), 'c-b');
  const merged = reconcileFindings(failure.findings, fixed.findings, {
    atRevision: fixed.specRevision,
    verifiedCheckIds: fixed.verifiedCheckIds,
  });
  const carried = merged.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'resolved');
});

test('control: a newer observation without a verifying pass makes the failure historical', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const quiet = observe(4, null, 'c-none');
  assert.deepEqual(quiet.verifiedCheckIds, []);
  const merged = reconcileFindings(failure.findings, quiet.findings, {
    atRevision: quiet.specRevision,
    verifiedCheckIds: quiet.verifiedCheckIds,
  });
  const carried = merged.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'historical');
});

test('control: a fresh newer failure replaces an older record of the same finding', () => {
  const older = observe(3, outcome('failed', 1), 'c-rev3');
  const newer = observe(4, outcome('failed', 1), 'c-rev4');
  const merged = reconcileFindings(older.findings, newer.findings, {
    atRevision: newer.specRevision,
    verifiedCheckIds: newer.verifiedCheckIds,
  });
  const carried = merged.filter((finding) => finding.category === 'test');
  assert.equal(carried.length, 1);
  assert.equal(carried[0].revision, 4, 'legitimate progress still replaces the older record');
  assert.equal(carried[0].candidateId, 'c-rev4');
});

test('control: an advisory risk still resolves when the current computation is not older', () => {
  const overlapping = classify(
    inputs(
      [
        scope('s1', ['task.ui'], ['apps/frontend/**']),
        scope('s2', ['task.api'], ['apps/frontend/account/form.ts']),
      ],
      [],
    ),
    approvedGraph(4),
  );
  const risk = overlapping.findings.find((finding) => finding.id.startsWith('scope.overlap.'));
  assert.ok(risk);

  const separated = classify(
    inputs([scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/backend/**'])], []),
    approvedGraph(4),
  );
  const merged = reconcileFindings(overlapping.findings, separated.findings, {
    atRevision: separated.specRevision,
    verifiedCheckIds: [],
  });
  const carried = merged.find((finding) => finding.id === risk.id);
  assert.ok(carried);
  assert.equal(carried.state, 'resolved');
});

test('control: an older recomputation cannot resolve a newer advisory risk either', () => {
  const overlapping = classify(
    inputs(
      [
        scope('s1', ['task.ui'], ['apps/frontend/**'], { expectedSpecRevision: 4 }),
        scope('s2', ['task.api'], ['apps/frontend/account/form.ts'], { expectedSpecRevision: 4 }),
      ],
      [],
    ),
    approvedGraph(4),
  );
  const risk = overlapping.findings.find((finding) => finding.id.startsWith('scope.overlap.'));
  assert.ok(risk);

  const older = classify(
    inputs([scope('s1', ['task.ui'], ['apps/frontend/**'])], []),
    approvedGraph(3),
  );
  const merged = reconcileFindings(overlapping.findings, older.findings, {
    atRevision: older.specRevision,
    verifiedCheckIds: [],
  });
  const carried = merged.find((finding) => finding.id === risk.id);
  assert.ok(carried);
  assert.equal(carried.state, 'open');
  assert.equal(carried.revision, 4);
});

test('an already resolved or historical record is not reopened by reconciliation', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const closed: Finding[] = failure.findings.map((finding) => ({ ...finding, state: 'historical' as const }));
  const merged = reconcileFindings(closed, [], { atRevision: 4, verifiedCheckIds: [] });
  assert.ok(merged.every((finding) => finding.state === 'historical'));
});
