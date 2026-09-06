/**
 * P2 regression: an observation made against an older approved revision must not replace,
 * resolve or downgrade a newer record. Each revision below gets its own scopes, snapshot
 * revision, distinct synthetic manifest hash and evidence bound to that same revision.
 *
 * The controls that previously resolved a failure now need an APPROVED PER-FAILURE
 * clearance, produced by the shared `matchFailureClearances`. Supplying a verified check id
 * is no longer authority, and `test/clearance.test.ts` proves that separately.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.js';
import { candidateRef, reconcileFindings } from '../src/findings.js';
import type { AnalysisResult, CheckOutcome, ExecutionEvidence, Finding, RunnerJob } from '../src/types.js';
import {
  approvedClearances,
  approvedGraph,
  digest,
  evidenceFor,
  inputs,
  jobFor,
  scope,
  snapshot,
  TEST_PROFILE,
} from './helpers.js';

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

type Observation = { result: AnalysisResult; job: RunnerJob; evidence: ExecutionEvidence | null };

/** One coherent observation of the project at a given approved revision. */
function observeFull(revision: number, checks: CheckOutcome[] | null, label: string, attemptId = 'attempt.1'): Observation {
  const snapshots = [
    snapshot('s1', ['apps/frontend/account/form.ts'], {
      specRevision: revision,
      manifestHash: digest('s1@' + String(revision) + '@' + label),
    }),
  ];
  const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**'], { expectedSpecRevision: revision })];
  const job = jobFor(snapshots, { specRevision: revision });
  const evidence =
    checks === null
      ? null
      : evidenceFor(job, checks, {
          attemptId,
          status: checks.some((check) => check.result === 'failed') ? 'failed' : 'passed',
        });
  const result = classify(
    inputs(scopes, snapshots, evidence === null ? [] : [evidence], { job }),
    approvedGraph(revision),
  );
  return { result, job, evidence };
}

function observe(revision: number, checks: CheckOutcome[] | null, label: string): AnalysisResult {
  return observeFull(revision, checks, label).result;
}

function testFinding(result: AnalysisResult): Finding {
  const matched = result.findings.filter((finding) => finding.category === 'test');
  assert.equal(matched.length, 1, 'expected exactly one executed-check finding');
  return matched[0]!;
}

/** Reconciliation context for an observation that carries no clearance at all. */
function withoutClearance(observation: Observation, failureIds: readonly string[] = []) {
  const versions: Record<string, number> = {};
  for (const id of failureIds) versions[id] = 1;
  return {
    atRevision: observation.result.specRevision,
    clearances: [],
    persistedVersions: versions,
    currentCandidateDigest: observation.evidence?.candidateDigest ?? 'a'.repeat(64),
    currentAttemptId: observation.evidence?.attemptId ?? 'attempt.none',
    currentOrdinal: 2,
  };
}

test('P2 case 1: an older valid pass cannot resolve a newer failure', () => {
  const newerFailure = observe(4, outcome('failed', 1), 'c-rev4');
  const failure = testFinding(newerFailure);
  assert.equal(failure.revision, 4);

  const olderPass = observeFull(3, outcome('passed', 0), 'c-rev3');
  assert.deepEqual(olderPass.result.verifiedCheckIds, ['check.email']);

  const merged = reconcileFindings(newerFailure.findings, olderPass.result.findings, withoutClearance(olderPass, [failure.id]));
  const carried = merged.findings.find((finding) => finding.id === failure.id);
  assert.ok(carried);
  assert.equal(carried.state, 'open', 'a revision-3 pass says nothing about a revision-4 failure');
  assert.equal(carried.revision, 4);
});

test('P2 case 2: an older record with the same stable id cannot downgrade the newer one', () => {
  const newerFailure = observe(4, outcome('failed', 1), 'c-rev4');
  const olderFailure = observeFull(3, outcome('failed', 1), 'c-rev3');
  const newer = testFinding(newerFailure);
  const older = testFinding(olderFailure.result);
  assert.equal(newer.id, older.id, 'the identifier is intentionally stable across revisions');

  const merged = reconcileFindings(newerFailure.findings, olderFailure.result.findings, withoutClearance(olderFailure));
  const carried = merged.findings.filter((finding) => finding.id === newer.id);
  assert.equal(carried.length, 1, 'a stable identifier must not appear twice');
  assert.equal(carried[0]!.revision, 4, 'the newer record is kept, not overwritten by the older one');
  assert.equal(carried[0]!.state, 'open');
});

test('control: a current pass at the same revision resolves the failure once its clearance is approved', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const failureFinding = testFinding(failure);
  const fixed = observeFull(4, outcome('passed', 0), 'c-b', 'attempt.2');
  assert.ok(fixed.evidence);

  const match = approvedClearances({
    job: fixed.job,
    profile: TEST_PROFILE,
    evidence: fixed.evidence,
    failures: [
      {
        findingId: failureFinding.id,
        version: 1,
        failedCheckIds: ['check.email'],
        uncoveredAcceptanceIds: ['ac.email'],
      },
    ],
  });
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  assert.equal(match.approved.length, 1, match.records[0]?.reasons.map((r) => r.code).join(', '));

  const merged = reconcileFindings(failure.findings, fixed.result.findings, {
    atRevision: fixed.result.specRevision,
    clearances: match.approved,
    persistedVersions: { [failureFinding.id]: 1 },
    currentCandidateDigest: fixed.evidence.candidateDigest,
    currentAttemptId: fixed.evidence.attemptId,
    currentOrdinal: 2,
  });
  const carried = merged.findings.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'resolved');
});

test('control: a newer observation without a verifying pass makes the failure historical', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const failureFinding = testFinding(failure);
  const quiet = observeFull(4, null, 'c-none');
  assert.deepEqual(quiet.result.verifiedCheckIds, []);
  const merged = reconcileFindings(failure.findings, quiet.result.findings, withoutClearance(quiet, [failureFinding.id]));
  const carried = merged.findings.find((finding) => finding.category === 'test');
  assert.ok(carried);
  assert.equal(carried.state, 'historical');
});

test('control: a fresh newer failure replaces an older record of the same finding', () => {
  const older = observe(3, outcome('failed', 1), 'c-rev3');
  const newer = observeFull(4, outcome('failed', 1), 'c-rev4');
  const merged = reconcileFindings(older.findings, newer.result.findings, withoutClearance(newer));
  const carried = merged.findings.filter((finding) => finding.category === 'test');
  assert.equal(carried.length, 1);
  assert.equal(carried[0]!.revision, 4, 'legitimate progress still replaces the older record');
  assert.equal(carried[0]!.candidateId, candidateRef(newer.evidence!.candidateDigest));
});

test('control: an advisory risk still resolves when the current computation is not older', () => {
  const overlapping = classify(
    inputs(
      [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/frontend/account/form.ts'])],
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
    clearances: [],
    persistedVersions: {},
    currentCandidateDigest: 'a'.repeat(64),
    currentAttemptId: 'attempt.none',
    currentOrdinal: 1,
  });
  const carried = merged.findings.find((finding) => finding.id === risk.id);
  assert.ok(carried);
  assert.equal(carried.state, 'resolved', 'a scope-only risk needs no clearance and no execution attempt');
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

  const older = classify(inputs([scope('s1', ['task.ui'], ['apps/frontend/**'])], []), approvedGraph(3));
  const merged = reconcileFindings(overlapping.findings, older.findings, {
    atRevision: older.specRevision,
    clearances: [],
    persistedVersions: {},
    currentCandidateDigest: 'a'.repeat(64),
    currentAttemptId: 'attempt.none',
    currentOrdinal: 1,
  });
  const carried = merged.findings.find((finding) => finding.id === risk.id);
  assert.ok(carried);
  assert.equal(carried.state, 'open');
  assert.equal(carried.revision, 4);
});

test('an already resolved or historical record is not reopened by reconciliation', () => {
  const failure = observe(4, outcome('failed', 1), 'c-a');
  const closed: Finding[] = failure.findings.map((finding) => ({ ...finding, state: 'historical' as const }));
  const merged = reconcileFindings(closed, [], {
    atRevision: 4,
    clearances: [],
    persistedVersions: {},
    currentCandidateDigest: 'a'.repeat(64),
    currentAttemptId: 'attempt.none',
    currentOrdinal: 1,
  });
  assert.ok(merged.findings.every((finding) => finding.state === 'historical'));
});
