/**
 * Per-persisted-failure clearance, exercised against the ACTUAL shared decision.
 *
 * The defect this file exists for: a bare list of verified check ids plus "is this the
 * current attempt" clears every failure that mentions the check. Two persisted failures can
 * name the same check and still deserve opposite answers, because they cover different
 * participants, different previous attempts or different versions of the record.
 *
 * Every clearance here is produced by `matchFailureClearances` from `@cocurrent/contracts`.
 * This package implements no second clearance algorithm; what it implements is the INPUT
 * BOUNDARY that refuses a record which is forged, stale, duplicated, or bound to a
 * different finding, attempt, candidate or ordinal than the one being reconciled.
 *
 * Nothing here is provenance, persistence or concurrency evidence. The apply transaction
 * that re-reads source, attempt and failure version before writing is server work and is
 * NOT implemented; these are pure-function decisions over facts a server would have
 * resolved.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { matchFailureClearances, checkProfileDigest } from '@cocurrent/contracts';
import type { ClearanceRecord, ExecutionEvidence, RunnerJob, SourcePosition } from '@cocurrent/contracts';
import { reconcileFindings, bindFinding } from '../src/findings.js';
import type { Finding } from '../src/types.js';
import { evidenceFor, failed, jobFor, passed, snapshot, sourcePositionOf, TWO_CHECK_PROFILE } from './helpers.js';

const profile = TWO_CHECK_PROFILE;
const snapshots = [snapshot('session.api', ['apps/backend/account/api.ts']), snapshot('session.ui', ['apps/frontend/account/form.ts'])];
const job: RunnerJob = jobFor(snapshots, { checkProfileDigest: checkProfileDigest(profile) });
const position = sourcePositionOf(job);

const FAILURE_A = 'test.failed.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FAILURE_B = 'test.failed.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const RISK = 'scope.overlap.cccccccccccccccccccccccccccccccc';

/** A persisted execution failure, as reconciliation would have read it. */
function persistedFailure(id: string, checkId: string): Finding {
  return bindFinding(
    {
      id,
      category: 'test',
      severity: 'blocking',
      summary: 'Check ' + checkId + ' failed.',
      affectedIds: [checkId],
      paths: [],
      candidateId: 'candidate.' + 'd'.repeat(64),
      evidenceRefs: ['log/' + checkId],
    },
    3,
  );
}

/** A persisted scope-only risk, which must never travel through a clearance. */
const persistedRisk: Finding = bindFinding(
  {
    id: RISK,
    category: 'scope',
    severity: 'warning',
    summary: 'Declared scopes can select the same files.',
    affectedIds: [],
    paths: ['apps/frontend/**'],
    candidateId: null,
    evidenceRefs: [],
  },
  3,
);

type CaseSpec = {
  findingId: string;
  version: number;
  persistedVersion?: number;
  failedCheckIds: string[];
  uncoveredAcceptanceIds: string[];
  previousAttemptId?: string;
  selectionAttemptId?: string;
  includedSessionIds?: string[];
  selection?: null;
};

function decide(
  evidence: ExecutionEvidence,
  cases: CaseSpec[],
  options: { ordinal?: number; currentOrdinal?: number; evidencePosition?: SourcePosition } = {},
) {
  return matchFailureClearances({
    evidence,
    job,
    profile,
    ordering: {
      attemptId: evidence.attemptId,
      ordinal: options.ordinal ?? 2,
      currentOrdinal: options.currentOrdinal ?? 2,
    },
    evidencePosition: options.evidencePosition ?? position,
    currentPosition: position,
    cases: cases.map((spec) => {
      const previousAttemptId = spec.previousAttemptId ?? 'attempt.previous';
      const previousDigest = evidence.candidateDigest;
      return {
        identity: { findingId: spec.findingId, version: spec.version },
        persistedVersion: spec.persistedVersion ?? spec.version,
        failure: {
          candidateDigest: previousDigest,
          attemptId: previousAttemptId,
          failedCheckIds: spec.failedCheckIds,
          uncoveredAcceptanceIds: spec.uncoveredAcceptanceIds,
          excludedSessions: [],
        },
        selection:
          spec.selection === null
            ? null
            : {
                candidateDigest: previousDigest,
                attemptId: spec.selectionAttemptId ?? previousAttemptId,
                includedSessionIds: spec.includedSessionIds ?? ['session.api', 'session.ui'],
                excludedSessionIds: [],
              },
      };
    }),
  });
}

function codesFor(match: ReturnType<typeof decide>, findingId: string): string[] {
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  const record = match.records.find((item) => item.findingId === findingId);
  assert.ok(record, 'expected a decision for ' + findingId);
  return record.reasons.map((reason) => reason.code);
}

function context(evidence: ExecutionEvidence, clearances: readonly ClearanceRecord[], versions: Record<string, number>) {
  return {
    atRevision: 3,
    clearances,
    persistedVersions: versions,
    currentCandidateDigest: evidence.candidateDigest,
    currentAttemptId: evidence.attemptId,
    currentOrdinal: 2,
  };
}

/* -------------------------------------------------------------------------- */
/* Two failures naming ONE check                                              */
/* -------------------------------------------------------------------------- */

test('two failures sharing a check get independent decisions, and one clearance clears only its own', () => {
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'passed',
  });

  const match = decide(evidence, [
    // Same check, same acceptance criterion. The ONLY difference is the participant set the
    // failing candidate actually covered.
    { findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
    {
      findingId: FAILURE_B,
      version: 1,
      failedCheckIds: ['check.email'],
      uncoveredAcceptanceIds: ['ac.email'],
      includedSessionIds: ['session.api', 'session.ui', 'session.mobile'],
    },
  ]);
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');

  assert.deepEqual(codesFor(match, FAILURE_A), [], 'the contained failure is cleared');
  assert.ok(codesFor(match, FAILURE_B).includes('PARTICIPANTS_DROPPED'), 'the wider failure is not');
  assert.deepEqual(
    match.approved.map((record) => record.findingId),
    [FAILURE_A],
  );

  const merged = reconcileFindings(
    [persistedFailure(FAILURE_A, 'check.email'), persistedFailure(FAILURE_B, 'check.email')],
    [],
    context(evidence, match.approved, { [FAILURE_A]: 1, [FAILURE_B]: 1 }),
  );
  const states = new Map(merged.findings.map((finding) => [finding.id, finding.state]));
  assert.equal(states.get(FAILURE_A), 'resolved');
  assert.equal(states.get(FAILURE_B), 'historical', 'one clearance must not clear the other failure');
});

test('a complete failed candidate clears only the prior failure it fully re-proved', () => {
  // check.email passes, check.ui fails. The candidate's own status stays failed.
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), failed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'failed',
  });
  assert.equal(evidence.status, 'failed');

  const match = decide(evidence, [
    { findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
    { findingId: FAILURE_B, version: 1, failedCheckIds: ['check.ui'], uncoveredAcceptanceIds: ['ac.ui'] },
  ]);
  assert.deepEqual(codesFor(match, FAILURE_A), [], 'the re-proven failure clears even from a failed candidate');
  assert.ok(codesFor(match, FAILURE_B).includes('FAILED_CHECKS_NOT_REPROVEN'));
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  assert.deepEqual(
    match.approved.map((record) => record.findingId),
    [FAILURE_A],
  );
});

/* -------------------------------------------------------------------------- */
/* Attempts, versions and source position                                     */
/* -------------------------------------------------------------------------- */

test('a retry sharing the candidate digest is still a different attempt', () => {
  const retry = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.retry',
    status: 'passed',
  });
  const first = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.first',
    status: 'passed',
  });
  assert.equal(retry.candidateDigest, first.candidateDigest, 'a retry shares the candidate identity');
  assert.notEqual(retry.attemptId, first.attemptId);

  // A selection resolved for one attempt must not authorize a decision about another.
  const unbound = decide(retry, [
    {
      findingId: FAILURE_A,
      version: 1,
      failedCheckIds: ['check.email'],
      uncoveredAcceptanceIds: ['ac.email'],
      previousAttemptId: 'attempt.previous',
      selectionAttemptId: 'attempt.someone-else',
    },
  ]);
  assert.ok(codesFor(unbound, FAILURE_A).includes('FAILURE_SELECTION_UNBOUND'));

  // And a clearance computed for the retry must not be applied while reconciling a later
  // attempt of the same candidate.
  const match = decide(retry, [
    { findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
  ]);
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  assert.equal(match.approved.length, 1);

  const later = { ...context(retry, match.approved, { [FAILURE_A]: 1 }), currentAttemptId: 'attempt.later' };
  const merged = reconcileFindings([persistedFailure(FAILURE_A, 'check.email')], [], later);
  assert.equal(merged.findings[0]?.state, 'historical');
  assert.deepEqual(
    merged.refusedClearances.map((item) => item.code),
    ['NOT_THE_CURRENT_ATTEMPT'],
  );
});

test('a changed persisted version and a stale ordinal both preserve the failure', () => {
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'passed',
  });

  const moved = decide(evidence, [
    { findingId: FAILURE_A, version: 1, persistedVersion: 2, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
  ]);
  assert.ok(codesFor(moved, FAILURE_A).includes('FAILURE_VERSION_CHANGED'));

  const stale = decide(
    evidence,
    [{ findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] }],
    { ordinal: 1, currentOrdinal: 2 },
  );
  assert.ok(codesFor(stale, FAILURE_A).includes('STALE_ATTEMPT'));
});

test('a delayed observation whose source moved cannot clear', () => {
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'passed',
  });
  const behind: SourcePosition = {
    specRevision: position.specRevision,
    sequences: Object.fromEntries(Object.entries(position.sequences).map(([session]) => [session, 0])),
  };
  const match = decide(
    evidence,
    [{ findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] }],
    { evidencePosition: behind },
  );
  assert.ok(codesFor(match, FAILURE_A).includes('SOURCE_MOVED'));
});

/* -------------------------------------------------------------------------- */
/* Non-authoritative evidence stays non-resolving                              */
/* -------------------------------------------------------------------------- */

test('incomplete, participant-excluding and superseded evidence all clear nothing', () => {
  const checks = [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])];
  const cases: CaseSpec[] = [
    { findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
  ];

  const incomplete = evidenceFor(job, checks, {
    attemptId: 'attempt.partial',
    status: 'incomplete',
    excludedSessions: ['session.ui'],
  });
  assert.ok(codesFor(decide(incomplete, cases), FAILURE_A).includes('COVERAGE_LIMITED'));

  const superseded = evidenceFor(job, checks, { attemptId: 'attempt.old', status: 'superseded' });
  const supersededCodes = codesFor(decide(superseded, cases), FAILURE_A);
  assert.ok(supersededCodes.includes('NOT_AN_AUTHORITATIVE_OUTCOME'));
  assert.ok(supersededCodes.includes('NOT_AUTHORITATIVE'));

  const cancelled = evidenceFor(job, checks, { attemptId: 'attempt.cancelled', status: 'cancelled' });
  assert.ok(codesFor(decide(cancelled, cases), FAILURE_A).includes('NOT_AUTHORITATIVE'));

  for (const evidence of [incomplete, superseded, cancelled]) {
    const match = decide(evidence, cases);
    assert.equal(match.ok, true);
    if (!match.ok) throw new Error('unreachable');
    assert.deepEqual(match.approved, [], evidence.status + ' must approve nothing');
  }
});

/* -------------------------------------------------------------------------- */
/* The local input boundary: forged and mismatched records                     */
/* -------------------------------------------------------------------------- */

test('forged and mismatched clearance records are refused at the analysis input boundary', () => {
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'passed',
  });
  const match = decide(evidence, [
    { findingId: FAILURE_A, version: 1, failedCheckIds: ['check.email'], uncoveredAcceptanceIds: ['ac.email'] },
  ]);
  assert.equal(match.ok, true);
  if (!match.ok) throw new Error('unreachable');
  const genuine = match.approved[0];
  assert.ok(genuine);

  const previous = [persistedFailure(FAILURE_A, 'check.email'), persistedRisk];
  const versions = { [FAILURE_A]: 1 };

  const refusals: [string, unknown][] = [
    // A caller that hands over the unfiltered `records` array instead of `approved`.
    ['NOT_CLEARED', { ...genuine, cleared: false }],
    ['UNKNOWN_FINDING', { ...genuine, findingId: 'test.failed.' + 'e'.repeat(32) }],
    // A scope-only risk must never travel through a failure clearance: doing so would
    // require inventing a runner attempt that never happened.
    ['NOT_AN_EXECUTION_FINDING', { ...genuine, findingId: RISK }],
    ['FAILURE_VERSION_STALE', { ...genuine, failureVersion: 2 }],
    ['NOT_THE_CURRENT_CANDIDATE', { ...genuine, currentCandidateDigest: 'f'.repeat(64) }],
    ['NOT_THE_CURRENT_ATTEMPT', { ...genuine, currentAttemptId: 'attempt.other' }],
    ['NOT_THE_CURRENT_ORDINAL', { ...genuine, currentOrdinal: 99 }],
    ['CLEARANCE_SELF_REFERENTIAL', { ...genuine, previousAttemptId: genuine.currentAttemptId }],
    ['MALFORMED_CLEARANCE', null],
    ['MALFORMED_CLEARANCE', { ...genuine, failureVersion: 'one' }],
  ];

  for (const [code, forged] of refusals) {
    const merged = reconcileFindings(previous, [], context(evidence, [forged as ClearanceRecord], versions));
    assert.deepEqual(
      merged.refusedClearances.map((item) => item.code),
      [code],
      'expected refusal ' + code,
    );
    const carried = merged.findings.find((finding) => finding.id === FAILURE_A);
    assert.ok(carried);
    assert.notEqual(carried.state, 'resolved', code + ' must preserve the failure');
  }

  // Two records for one finding: neither is applied, because a failure gets one decision.
  const duplicated = reconcileFindings(previous, [], context(evidence, [genuine, genuine], versions));
  assert.ok(duplicated.refusedClearances.some((item) => item.code === 'DUPLICATE_CLEARANCE'));
  assert.equal(duplicated.findings.find((finding) => finding.id === FAILURE_A)?.state, 'historical');

  // No re-read version supplied: staleness cannot be excluded, so nothing is cleared.
  const unknownVersion = reconcileFindings(previous, [], context(evidence, [genuine], {}));
  assert.deepEqual(
    unknownVersion.refusedClearances.map((item) => item.code),
    ['FAILURE_VERSION_UNKNOWN'],
  );
  assert.equal(unknownVersion.findings.find((finding) => finding.id === FAILURE_A)?.state, 'historical');

  // The control: the genuine record, correctly bound, does resolve.
  const applied = reconcileFindings(previous, [], context(evidence, [genuine], versions));
  assert.deepEqual(applied.refusedClearances, []);
  assert.equal(applied.findings.find((finding) => finding.id === FAILURE_A)?.state, 'resolved');
  // ...and the scope-only risk resolves through its own observation currency, never a clearance.
  assert.equal(applied.findings.find((finding) => finding.id === RISK)?.state, 'resolved');
});

test('a sparse or non-array clearance list cannot smuggle a hole past validation', () => {
  const evidence = evidenceFor(job, [passed('check.email', ['ac.email']), passed('check.ui', ['ac.ui'])], {
    attemptId: 'attempt.current',
    status: 'passed',
  });
  // A genuinely sparse array: `length` is set without assigning elements, so both indexes
  // are HOLES rather than stored undefined values. `forEach`/`map`/`every` skip holes, so a
  // validator written with them would report clean and then produce a record array with a
  // hole in it. A hole is not a case.
  const sparse: ClearanceRecord[] = [];
  sparse.length = 2;
  const merged = reconcileFindings(
    [persistedFailure(FAILURE_A, 'check.email')],
    [],
    context(evidence, sparse, { [FAILURE_A]: 1 }),
  );
  assert.equal(merged.refusedClearances.length, 2);
  assert.ok(merged.refusedClearances.every((item) => item.code === 'MALFORMED_CLEARANCE'));
  assert.equal(merged.findings[0]?.state, 'historical');
});
