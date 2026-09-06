/**
 * Deletion audit for the local consistency rules that the shared layer replaced.
 *
 * `src/consistency.ts` used to implement eleven rules. Nine were removed as duplication and
 * two were kept because the shared layer does not cover them. The dispatch condition for
 * removing duplicated logic is that tests prove equivalent enforcement, so each removed
 * rule appears below with the counterexample it originally refused, and the assertion is
 * that the shared `executionEvidenceProblems` still refuses that exact record.
 *
 * The removal is therefore auditable rather than asserted: if a future shared revision
 * stopped refusing one of these, this file fails and the local rule has to come back.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { executionEvidenceProblems } from '@cocurrent/contracts';
import type { CheckOutcome } from '@cocurrent/contracts';
import { evidenceProblems } from '../src/consistency.js';
import { evidenceFor, jobFor, snapshot, TEST_PROFILE } from './helpers.js';

const snapshots = [snapshot('s1', ['apps/frontend/account/form.ts'])];
const job = jobFor(snapshots);

function check(result: CheckOutcome['result'], exitCode: number | null, checkId = 'check.email'): CheckOutcome {
  return { checkId, acceptanceIds: ['ac.email'], exitCode, result, evidenceRef: 'runner://x/' + checkId };
}

/** Every rule removed from src/consistency.ts, with the code that now enforces it. */
const REMOVED: {
  removedLocalCode: string;
  nowEnforcedBy: string;
  counterexample: Parameters<typeof evidenceFor>[1];
  status: Parameters<typeof evidenceFor>[2];
}[] = [
  {
    removedLocalCode: 'CHECK_PASSED_WITH_NONZERO_EXIT',
    nowEnforcedBy: 'PASSED_WITHOUT_ZERO_EXIT',
    counterexample: [check('passed', 1)],
    status: { status: 'passed' },
  },
  {
    removedLocalCode: 'CHECK_PASSED_WITHOUT_EXIT',
    nowEnforcedBy: 'PASSED_WITHOUT_ZERO_EXIT',
    counterexample: [check('passed', null)],
    status: { status: 'passed' },
  },
  {
    removedLocalCode: 'CHECK_FAILED_WITH_ZERO_EXIT',
    nowEnforcedBy: 'FAILED_WITH_ZERO_EXIT',
    counterexample: [check('failed', 0)],
    status: { status: 'failed' },
  },
  {
    removedLocalCode: 'CHECK_NOT_RUN_WITH_EXIT',
    nowEnforcedBy: 'NOT_RUN_WITH_EXIT',
    counterexample: [check('not_run', 0)],
    status: { status: 'setup_required' },
  },
  {
    removedLocalCode: 'CHECK_DUPLICATE_ID',
    nowEnforcedBy: 'DUPLICATE_CHECK',
    counterexample: [check('passed', 0), check('passed', 0)],
    status: { status: 'passed' },
  },
  {
    removedLocalCode: 'PRE_EXECUTION_WITH_COMPLETED_CHECK',
    nowEnforcedBy: 'COMPLETED_CHECK_BEFORE_EXECUTION',
    counterexample: [check('passed', 0)],
    status: { status: 'queued' },
  },
  {
    removedLocalCode: 'STATUS_PASSED_WITH_FAILED_CHECK',
    nowEnforcedBy: 'PASSED_WITHOUT_FULL_COVERAGE',
    counterexample: [check('failed', 1)],
    status: { status: 'passed' },
  },
  {
    removedLocalCode: 'STATUS_FAILED_WITHOUT_FAILED_CHECK',
    nowEnforcedBy: 'FAILED_WITHOUT_A_FAILURE',
    counterexample: [check('passed', 0)],
    status: { status: 'failed' },
  },
  {
    removedLocalCode: 'STATUS_PASSED_WITH_EXCLUDED_SESSIONS',
    nowEnforcedBy: 'PASSED_WITH_EXCLUDED_PARTICIPANTS',
    counterexample: [check('passed', 0)],
    status: { status: 'passed', excludedSessions: ['s9'] },
  },
];

test('every rule removed from this package is still refused by the shared layer', () => {
  for (const entry of REMOVED) {
    const evidence = evidenceFor(job, entry.counterexample, entry.status);
    const shared = executionEvidenceProblems(evidence, job, TEST_PROFILE).map((problem) => problem.code);
    assert.ok(
      shared.includes(entry.nowEnforcedBy),
      entry.removedLocalCode + ' was removed but ' + entry.nowEnforcedBy + ' did not fire; got ' + shared.join(', '),
    );
    // And the record still reaches this package as a refusal, whichever layer produced it.
    const combined = evidenceProblems(evidence, job, TEST_PROFILE);
    assert.ok(combined.length > 0, entry.removedLocalCode + ': the record must still be refused');
    assert.ok(combined.some((problem) => problem.source === 'shared'));
  }
});

test('the two rules kept locally are genuinely not covered upstream', () => {
  // 1. A profile that approves no checks satisfies PASSED_WITHOUT_FULL_COVERAGE vacuously,
  //    so upstream accepts a pass that executed nothing. The local rule refuses it.
  const emptyProfile = { ...TEST_PROFILE, commands: [] };
  const emptyJob = jobFor(snapshots, { checkProfileDigest: '0'.repeat(64) });
  const nothingRan = evidenceFor(emptyJob, [], { status: 'passed', checkProfileDigest: '0'.repeat(64) });
  const sharedCodes = executionEvidenceProblems(nothingRan, emptyJob, emptyProfile).map((p) => p.code);
  assert.equal(
    sharedCodes.includes('PASSED_WITHOUT_FULL_COVERAGE'),
    false,
    'upstream is vacuously satisfied by an empty profile',
  );
  const local = evidenceProblems(nothingRan, emptyJob, emptyProfile);
  assert.ok(
    local.some((problem) => problem.code === 'STATUS_PASSED_WITHOUT_PASSED_CHECK' && problem.source === 'analysis'),
    'the local rule is what refuses a pass that executed nothing',
  );

  // 2. `incomplete` states that required coverage or participants are missing, so it must
  //    name them. Upstream has no rule for that at all; an unnamed exclusion is invisible.
  const unnamed = evidenceFor(job, [check('passed', 0)], { status: 'incomplete' });
  assert.deepEqual(executionEvidenceProblems(unnamed, job, TEST_PROFILE), []);
  const localUnnamed = evidenceProblems(unnamed, job, TEST_PROFILE);
  assert.ok(
    localUnnamed.some(
      (problem) => problem.code === 'INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS' && problem.source === 'analysis',
    ),
  );
});

test('the shared layer is stricter about a failed check with no exit status', () => {
  // The previous local rule permitted `failed` + null exit unconditionally, which let a
  // check that never started be reported as a semantic failure. The shared rule requires a
  // bounded termination record saying execution STARTED and was interrupted; a check that
  // never started is not_run. No exit code is invented for either.
  const noTermination = evidenceFor(job, [check('failed', null)], { status: 'failed' });
  assert.ok(
    evidenceProblems(noTermination, job, TEST_PROFILE).some(
      (problem) => problem.code === 'FAILED_NULL_WITHOUT_TERMINATION',
    ),
  );

  const killed = evidenceFor(
    job,
    [{ ...check('failed', null), termination: { kind: 'killed', detail: 'container terminated at the memory limit' } }],
    { status: 'failed' },
  );
  assert.deepEqual(evidenceProblems(killed, job, TEST_PROFILE), [], 'a bounded termination record is accepted');

  // A fabricated exit code is exactly what the termination record exists to avoid.
  const fabricated = evidenceFor(job, [check('failed', 137)], { status: 'failed' });
  assert.deepEqual(evidenceProblems(fabricated, job, TEST_PROFILE), [], 'a real observed exit is still valid');
  assert.notEqual(killed.checks[0]?.exitCode, 137, 'an interrupted check keeps a null exit, never an invented 137');
});

test('diagnostics stay in a total order that does not depend on arrival order', () => {
  const forward = evidenceFor(job, [check('passed', 1), check('not_run', 5, 'check.zzz')], { status: 'passed' });
  const backward = evidenceFor(job, [check('not_run', 5, 'check.zzz'), check('passed', 1)], { status: 'passed' });
  assert.deepEqual(evidenceProblems(forward, job, TEST_PROFILE), evidenceProblems(backward, job, TEST_PROFILE));
});
