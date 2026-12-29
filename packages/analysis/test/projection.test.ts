/**
 * `projectDemoStatus` — the integration projection C1 calls on actual runner results.
 *
 * The result VOCABULARY here is real: the two headline cases launch the trusted check in a
 * real child process on `process.execPath` with a bounded argv, and feed its ACTUAL exit
 * code and result string into the projection. Nothing about that outcome is mocked.
 *
 * The IDENTITY inputs are synthetic and are labelled as such: the job, snapshots, scopes,
 * ordinals and source positions are fixtures standing in for facts a server would have
 * persisted. That is the honest boundary of a pure-function test. It establishes local
 * behaviour only; container execution provenance, authentication and the database apply
 * transaction remain owner gates and are not simulated.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { candidateDigest, checkProfileDigest } from '@cocurrent/contracts';
import type { CheckProfile, RunnerJob } from '@cocurrent/contracts';
import { projectDemoStatus } from '../src/projection.js';
import type { DemoRunnerResult, DemoSourcePosition, ProjectDemoStatusInput } from '../src/projection.js';
import { parseApprovedGraph } from '../src/input.js';
import type { ApprovedGraph, DeclaredScope, SnapshotSummary } from '../src/types.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const SPEC_REVISION = 1;
const EPOCH = 'epoch.demo';

const profile = JSON.parse(
  readFileSync(new URL('../fixtures/demo/profile.json', import.meta.url), 'utf8'),
) as CheckProfile;

const graph: ApprovedGraph = parseApprovedGraph(
  JSON.parse(readFileSync(new URL('../fixtures/demo/graph.json', import.meta.url), 'utf8')) as unknown,
  SPEC_REVISION,
);

/** The digests the dispatch supplied are DATA. They are recomputed, never trusted. */
const SUPPLIED_PROFILE_DIGEST = '0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387';
const SUPPLIED_IMAGE = 'sha256:e9b5516b06baeaea9a8e65a7aec6a85fbb960a30b52b66968f2c8092b3e2a3eb';

const API_MANIFEST = 'a'.repeat(63) + '1';
const UI_MANIFEST = 'b'.repeat(63) + '2';

function snapshot(sessionId: string, manifestHash: string, path: string, sequence: number): SnapshotSummary {
  return {
    sessionId,
    epochId: EPOCH,
    sequence,
    specRevision: SPEC_REVISION,
    intentRevision: 1,
    manifestHash,
    files: [{ path, operation: 'upsert' }],
  };
}

function scope(sessionId: string, taskId: string, path: string): DeclaredScope {
  return {
    sessionId,
    taskIds: [taskId],
    requirementIds: ['req.email'],
    contractIds: [],
    plannedPaths: [path],
    expectedSpecRevision: SPEC_REVISION,
    expectedIntentRevision: 1,
  };
}

const snapshots = [
  snapshot('session.api', API_MANIFEST, 'src/producer.ts', 4),
  snapshot('session.ui', UI_MANIFEST, 'src/consumer.ts', 7),
];
const scopes = [scope('session.api', 'task.api', 'src/producer.ts'), scope('session.ui', 'task.ui', 'src/consumer.ts')];

function jobFor(selected: readonly SnapshotSummary[]): RunnerJob {
  return {
    projectId: graph.projectId,
    epochId: EPOCH,
    baseCommit: 'c525557a59b91c36652052776110afe033afdf37',
    specRevision: SPEC_REVISION,
    participants: selected.map((item) => ({
      sessionId: item.sessionId,
      manifestHash: item.manifestHash,
      sequence: item.sequence,
    })),
    checkProfileDigest: checkProfileDigest(profile),
    runnerImageDigest: profile.runnerImageDigest,
    imageIdentityKind: 'registry-manifest',
    policyVersion: '0.2.0',
  };
}

const job = jobFor(snapshots);
const DIGEST = candidateDigest(job);
const POSITION: DemoSourcePosition = { specRevision: SPEC_REVISION, sequences: { 'session.api': 4, 'session.ui': 7 } };

function input(overrides: Partial<ProjectDemoStatusInput> = {}): ProjectDemoStatusInput {
  return {
    job,
    attemptId: 'attempt.1',
    ordinal: 1,
    sourcePosition: POSITION,
    result: {
      candidateDigest: DIGEST,
      attemptId: 'attempt.1',
      status: 'passed',
      checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
    },
    currentIdentity: { candidateDigest: DIGEST, attemptId: 'attempt.1', ordinal: 1, sourcePosition: POSITION },
    approvedGraph: graph,
    profile,
    snapshots,
    scopes,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Real trusted child-process outcomes supply the result vocabulary            */
/* -------------------------------------------------------------------------- */

type TrustedOutcome = { exitCode: number | null; result: string };

/** Launch the trusted entry point, chosen here and never read from the candidate. */
function runTrustedCheck(candidateRoot: string): TrustedOutcome {
  const harness = REPOSITORY_ROOT + 'packages/analysis/fixtures/trusted-check/harness/run-check.mjs';
  const run = spawnSync(process.execPath, [harness, '--candidate', REPOSITORY_ROOT + candidateRoot], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1 << 20,
    windowsHide: true,
  });
  assert.equal(run.error, undefined, 'the trusted check must start and finish within its bounds');
  const lines = (run.stdout ?? '').trim().split('\n');
  const report = JSON.parse(lines[lines.length - 1]!) as { result: string };
  return { exitCode: run.status, result: report.result };
}

/** Map a real trusted outcome into the runner result vocabulary, preserving both facts. */
function resultFromTrusted(outcome: TrustedOutcome, attemptId: string): DemoRunnerResult {
  const passed = outcome.result === 'passed' && outcome.exitCode === 0;
  return {
    candidateDigest: DIGEST,
    attemptId,
    status: passed ? 'passed' : 'failed',
    checks: [
      {
        checkId: 'check.email',
        result: passed ? 'passed' : 'failed',
        exitCode: outcome.exitCode,
      },
    ],
    logs: 'runner://demo/' + attemptId + '/check.email',
  };
}

test('the supplied demo profile digest and image are recomputed, not trusted as labels', () => {
  assert.equal(checkProfileDigest(profile), SUPPLIED_PROFILE_DIGEST, 'the dispatched profile digest must recompute');
  assert.equal(profile.runnerImageDigest, SUPPLIED_IMAGE);
  assert.equal(profile.profileId, 'profile.demo.email');
  // check.email maps ONLY ac.email in the approved profile.
  assert.deepEqual(
    profile.commands.map((command) => [command.checkId, [...command.acceptanceIds]]),
    [['check.email', ['ac.email']]],
  );
});

test('a real compatible trusted run projects as current_passed covering only ac.email', () => {
  const outcome = runTrustedCheck('packages/analysis/fixtures/trusted-check/candidates/compatible');
  assert.equal(outcome.exitCode, 0, 'the real trusted check passes on the compatible candidate');
  assert.equal(outcome.result, 'passed');

  const projection = projectDemoStatus(input({ result: resultFromTrusted(outcome, 'attempt.1') }));
  assert.equal(projection.current, true, projection.nonCurrentReasons.map((r) => r.code).join(', '));
  assert.equal(projection.state, 'current_passed');
  assert.deepEqual(projection.verifiedCheckIds, ['check.email']);
  assert.deepEqual(projection.coveredAcceptanceIds, ['ac.email']);
  assert.deepEqual(projection.observedPassedAcceptanceIds, ['ac.email']);
  assert.deepEqual(projection.uncoveredAcceptanceIds, []);
  // The whole point of ac.manual: a passing check must never make it covered.
  assert.deepEqual(projection.unverifiedAcceptanceIds, ['ac.manual']);
  assert.equal(projection.coveredAcceptanceIds.includes('ac.manual'), false);
  assert.deepEqual(projection.checkOutcomes, [
    { checkId: 'check.email', result: 'passed', exitCode: 0, termination: null },
  ]);
  assert.ok(projection.notProven.some((line) => /not overall application correctness/.test(line)));
});

test('a real failing trusted run names check.email, ac.email, ctr.email and req.email', () => {
  const outcome = runTrustedCheck('packages/analysis/fixtures/trusted-check/candidates/missing-email');
  assert.equal(outcome.exitCode, 1, 'the real trusted check fails on the broken candidate');
  assert.equal(outcome.result, 'failed');

  const projection = projectDemoStatus(input({ result: resultFromTrusted(outcome, 'attempt.1') }));
  assert.equal(projection.current, true, projection.nonCurrentReasons.map((r) => r.code).join(', '));
  assert.equal(projection.state, 'current_failed');
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.deepEqual(projection.coveredAcceptanceIds, [], 'a failed check covers nothing');
  assert.deepEqual(projection.uncoveredAcceptanceIds, ['ac.email']);

  const failure = projection.findings.find((finding) => finding.category === 'test');
  assert.ok(failure, 'a failed check must produce a visible finding');
  assert.equal(failure.severity, 'blocking');
  for (const id of ['check.email', 'ac.email', 'ctr.email', 'req.email']) {
    assert.ok(failure.affectedIds.includes(id), 'the failure must name ' + id + ' through approved relationships');
  }
  // Reached through approved edges, so the implementing tasks and components appear too.
  assert.ok(failure.affectedIds.includes('cmp.api'));
  assert.ok(failure.affectedIds.includes('cmp.ui'));
  assert.match(failure.summary, /failed with exit 1/);
  // The actual outcome is preserved verbatim beside the finding.
  assert.deepEqual(projection.checkOutcomes, [
    { checkId: 'check.email', result: 'failed', exitCode: 1, termination: null },
  ]);
  assert.equal(projection.coveredAcceptanceIds.includes('ac.manual'), false);
});

/* -------------------------------------------------------------------------- */
/* Synthetic identity fixtures (labelled): everything that must verify nothing  */
/* -------------------------------------------------------------------------- */

test('SYNTHETIC: a pass claimed with exit 1 is a contradiction and verifies nothing', () => {
  const projection = projectDemoStatus(
    input({
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'passed',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 1 }],
      },
    }),
  );
  assert.equal(projection.current, false);
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.deepEqual(projection.coveredAcceptanceIds, []);
  assert.ok(projection.nonCurrentReasons.some((reason) => reason.code === 'EVIDENCE_REFUSED'));
  assert.match(projection.nonCurrentReasons.map((r) => r.detail).join(' '), /PASSED_WITHOUT_ZERO_EXIT/);
  assert.equal(projection.state, 'historical');
  // The runner's actual claim is still visible; it is refused, not erased.
  assert.deepEqual(projection.checkOutcomes, [
    { checkId: 'check.email', result: 'passed', exitCode: 1, termination: null },
  ]);
});

test('SYNTHETIC: a wrong candidate digest verifies nothing', () => {
  const projection = projectDemoStatus(
    input({
      result: {
        candidateDigest: 'f'.repeat(64),
        attemptId: 'attempt.1',
        status: 'passed',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
      },
    }),
  );
  assert.equal(projection.current, false);
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.ok(projection.nonCurrentReasons.some((reason) => reason.code === 'IDENTITY_INCONSISTENT'));
});

test('SYNTHETIC: a missing or unselected participant verifies nothing', () => {
  const missing = projectDemoStatus(input({ snapshots: [snapshots[0]!] }));
  assert.equal(missing.current, false);
  assert.deepEqual(missing.verifiedCheckIds, []);
  assert.ok(missing.nonCurrentReasons.some((reason) => reason.code === 'PARTICIPANTS_NOT_SELECTED'));
  assert.match(missing.nonCurrentReasons.map((r) => r.detail).join(' '), /session\.ui/);

  const extra = projectDemoStatus(
    input({ snapshots: [...snapshots, snapshot('session.mobile', 'c'.repeat(64), 'src/mobile.ts', 1)] }),
  );
  assert.equal(extra.current, false);
  assert.ok(extra.nonCurrentReasons.some((reason) => reason.code === 'PARTICIPANTS_NOT_SELECTED'));

  const wrongManifest = projectDemoStatus(
    input({ snapshots: [snapshot('session.api', 'd'.repeat(64), 'src/producer.ts', 4), snapshots[1]!] }),
  );
  assert.equal(wrongManifest.current, false);
  assert.ok(wrongManifest.nonCurrentReasons.some((reason) => reason.code === 'PARTICIPANTS_NOT_SELECTED'));
});

test('SYNTHETIC: snapshot array order cannot change the projection', () => {
  const straight = projectDemoStatus(input());
  const reversed = projectDemoStatus(input({ snapshots: [...snapshots].toReversed(), scopes: [...scopes].toReversed() }));
  // Ordering comes from the job through the shared helpers, never from array position.
  assert.equal(JSON.stringify(reversed), JSON.stringify(straight));
  assert.equal(straight.current, true);
});

test('SYNTHETIC: a save admitted before a replacement attempt is prepared is historical', () => {
  // The attempt still matches. Only the sequences moved. This is the case the dispatch
  // names, and it is exactly where a projection that compared attempts alone would lie.
  const moved: DemoSourcePosition = { specRevision: SPEC_REVISION, sequences: { 'session.api': 5, 'session.ui': 7 } };
  const projection = projectDemoStatus(
    input({
      currentIdentity: { candidateDigest: DIGEST, attemptId: 'attempt.1', ordinal: 1, sourcePosition: moved },
    }),
  );
  assert.equal(projection.current, false);
  assert.equal(projection.state, 'historical');
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.deepEqual(projection.coveredAcceptanceIds, []);
  const reasons = projection.nonCurrentReasons.map((reason) => reason.code);
  assert.ok(reasons.includes('SOURCE_MOVED'));
  assert.equal(reasons.includes('NOT_THE_CURRENT_ATTEMPT'), false, 'the attempt genuinely still matches');
});

test('SYNTHETIC: a delayed old pass arriving after a newer failure clears nothing', () => {
  // A newer attempt (ordinal 2) is current. The old passing attempt 1 arrives late.
  const current = { candidateDigest: DIGEST, attemptId: 'attempt.2', ordinal: 2, sourcePosition: POSITION };
  const latePass = projectDemoStatus(
    input({
      attemptId: 'attempt.1',
      ordinal: 1,
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'passed',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
      },
      currentIdentity: current,
    }),
  );
  assert.equal(latePass.current, false);
  assert.equal(latePass.state, 'historical');
  assert.deepEqual(latePass.verifiedCheckIds, []);
  assert.deepEqual(latePass.coveredAcceptanceIds, []);
  const reasons = latePass.nonCurrentReasons.map((reason) => reason.code);
  assert.ok(reasons.includes('NOT_THE_CURRENT_ATTEMPT'));
  assert.ok(reasons.includes('STALE_ATTEMPT'));
  // This wrapper never resolves anything: it emits no resolved finding at all.
  assert.equal(
    latePass.findings.some((finding) => finding.state === 'resolved'),
    false,
  );
});

test('SYNTHETIC: a newer valid pass is current while the older failure stays historical', () => {
  const failing = projectDemoStatus(
    input({
      attemptId: 'attempt.1',
      ordinal: 1,
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'failed',
        checks: [{ checkId: 'check.email', result: 'failed', exitCode: 1 }],
      },
      currentIdentity: { candidateDigest: DIGEST, attemptId: 'attempt.2', ordinal: 2, sourcePosition: POSITION },
    }),
  );
  assert.equal(failing.current, false);
  assert.equal(failing.state, 'historical', 'the superseded failure stays visibly historical');
  assert.ok(failing.findings.some((finding) => finding.category === 'test'), 'its finding is retained, not erased');

  const fixed = projectDemoStatus(
    input({
      attemptId: 'attempt.2',
      ordinal: 2,
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.2',
        status: 'passed',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
      },
      currentIdentity: { candidateDigest: DIGEST, attemptId: 'attempt.2', ordinal: 2, sourcePosition: POSITION },
    }),
  );
  assert.equal(fixed.current, true, fixed.nonCurrentReasons.map((r) => r.code).join(', '));
  assert.equal(fixed.state, 'current_passed');
  assert.deepEqual(fixed.coveredAcceptanceIds, ['ac.email']);
  // Immutable history plus a current pointer: the new pass does not mark the old record
  // resolved, and this function emits no resolved finding.
  assert.equal(
    fixed.findings.some((finding) => finding.state === 'resolved'),
    false,
  );
});

test('SYNTHETIC: setup_required, conflict, incomplete and cancelled keep their own state', () => {
  const cases: { status: DemoRunnerResult['status']; expected: string }[] = [
    { status: 'setup_required', expected: 'setup_required' },
    { status: 'conflict', expected: 'conflict' },
    { status: 'incomplete', expected: 'incomplete' },
    { status: 'cancelled', expected: 'cancelled' },
  ];
  for (const item of cases) {
    const projection = projectDemoStatus(
      input({
        result: {
          candidateDigest: DIGEST,
          attemptId: 'attempt.1',
          status: item.status,
          checks: [{ checkId: 'check.email', result: 'not_run', exitCode: null }],
          setupReason: item.status === 'setup_required' ? 'the approved image is not present on this host' : undefined,
        },
      }),
    );
    assert.equal(projection.state, item.expected, item.status);
    assert.deepEqual(projection.verifiedCheckIds, [], item.status);
    assert.deepEqual(projection.coveredAcceptanceIds, [], item.status);
    assert.equal(projection.coveredAcceptanceIds.includes('ac.manual'), false, item.status);
  }
});

// What the runner reports when the commands passed over only part of the saved work.
test('SYNTHETIC: a passed check in an incomplete result covers nothing', () => {
  const projection = projectDemoStatus(
    input({
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'incomplete',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
      },
    }),
  );
  assert.equal(projection.state, 'incomplete');
  assert.equal(projection.current, false);
  assert.deepEqual(projection.coveredAcceptanceIds, []);
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.deepEqual(projection.uncoveredAcceptanceIds, ['ac.email']);
  // A run that gives no reason for being incomplete is still a contradiction.
  assert.match(projection.findings.map((finding) => finding.summary).join(), /INCOMPLETE_WITHOUT_EXCLUDED_SESSIONS/);
});

test('SYNTHETIC: a run that names what it left out does not contradict itself', () => {
  const projection = projectDemoStatus(
    input({
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'incomplete',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
        leftOut: { paths: [{ path: 'app/cart.ts', sessions: ['s1'] }, { path: 'lib.ts', sessions: ['s1'] }], count: 3 },
      },
    }),
  );
  assert.equal(projection.state, 'incomplete');
  assert.equal(projection.current, false);
  assert.deepEqual(projection.coveredAcceptanceIds, []);
  assert.deepEqual(projection.verifiedCheckIds, []);
  const said = projection.findings.map((finding) => finding.summary).join('\n');
  assert.doesNotMatch(said, /contradicts itself|expected session/);
  assert.match(said, /did not look at 3 saved file\(s\)/);
  // Findings reach viewers and older connectors; the names are in the report only.
  assert.doesNotMatch(JSON.stringify(projection.findings), /cart/);
});

test('SYNTHETIC: an unresolved current identity refuses currency rather than assuming it', () => {
  const projection = projectDemoStatus(input({ currentIdentity: null }));
  assert.equal(projection.current, false);
  assert.deepEqual(projection.verifiedCheckIds, []);
  assert.ok(projection.nonCurrentReasons.some((reason) => reason.code === 'NO_CURRENT_IDENTITY'));
});

test('SYNTHETIC: a profile that is not this job approved profile verifies nothing', () => {
  const otherProfile: CheckProfile = { ...profile, profileId: 'profile.other' };
  const projection = projectDemoStatus(input({ profile: otherProfile }));
  assert.equal(projection.current, false);
  assert.ok(projection.nonCurrentReasons.some((reason) => reason.code === 'PROFILE_NOT_FOR_THIS_JOB'));
  assert.deepEqual(projection.verifiedCheckIds, []);
});

test('SYNTHETIC: an ordinal that is not a server-assigned positive integer is refused', () => {
  const projection = projectDemoStatus(input({ ordinal: 0 }));
  assert.equal(projection.current, false);
  assert.ok(projection.nonCurrentReasons.some((reason) => reason.code === 'IDENTITY_INCONSISTENT'));
});

test('ac.manual is never covered by any outcome this projection can produce', () => {
  const statuses: DemoRunnerResult['status'][] = ['passed', 'failed', 'incomplete', 'conflict', 'setup_required', 'cancelled'];
  for (const status of statuses) {
    const projection = projectDemoStatus(
      input({
        result: {
          candidateDigest: DIGEST,
          attemptId: 'attempt.1',
          status,
          checks: [{ checkId: 'check.email', result: status === 'passed' ? 'passed' : 'not_run', exitCode: status === 'passed' ? 0 : null }],
        },
      }),
    );
    assert.equal(projection.coveredAcceptanceIds.includes('ac.manual'), false, status);
    assert.equal(projection.observedPassedAcceptanceIds.includes('ac.manual'), false, status);
    assert.ok(projection.unverifiedAcceptanceIds.includes('ac.manual'), status);
  }
});

/* -------------------------------------------------------------------------- */
/* D1: the result position must be bound to the job, not to another label      */
/* -------------------------------------------------------------------------- */

/**
 * Coordinator defect D1, reproduced against the published example before the fix.
 *
 * `positionsEqual(result, current)` compares two CALLER-SUPPLIED LABELS. Advancing the same
 * session in both satisfied it while the job and the supplied snapshots still named the old
 * sequence, and the projection reported current_passed with no reasons at all.
 */
const publishedExample = JSON.parse(
  readFileSync(new URL('../fixtures/demo/example.json', import.meta.url), 'utf8'),
) as { cases: Record<string, { input: ProjectDemoStatusInput }> };

test('D1: advancing the same session in BOTH position labels no longer defeats the check', () => {
  const mutated = structuredClone(publishedExample.cases.passed!.input);
  mutated.sourcePosition.sequences['session.api'] += 1;
  mutated.currentIdentity!.sourcePosition.sequences['session.api'] += 1;

  // The job and the supplied snapshots still name the OLD sequence.
  assert.equal(mutated.job.participants.find((p) => p.sessionId === 'session.api')?.sequence, 4);
  assert.equal(mutated.sourcePosition.sequences['session.api'], 5);

  const projection = projectDemoStatus(mutated);
  assert.equal(projection.current, false, 'two matching labels must not establish currency');
  assert.deepEqual(projection.verifiedCheckIds, [], 'an inconsistent position verifies nothing');
  assert.deepEqual(projection.coveredAcceptanceIds, [], 'and covers nothing');
  const reasons = projection.nonCurrentReasons.map((reason) => reason.code);
  assert.ok(reasons.includes('SOURCE_POSITION_NOT_FOR_THIS_JOB'), reasons.join(', '));
  // An inconsistency, NOT merely an older attempt: the labels agree with each other.
  assert.equal(reasons.includes('SOURCE_MOVED'), false);
  assert.match(
    projection.nonCurrentReasons.map((r) => r.detail).join(' '),
    /session\.api \(label 5, job 4\)/,
  );
});

test('D1: mutating only the result position is refused as an inconsistency', () => {
  const projection = projectDemoStatus(
    input({ sourcePosition: { specRevision: SPEC_REVISION, sequences: { 'session.api': 5, 'session.ui': 7 } } }),
  );
  assert.equal(projection.current, false);
  assert.deepEqual(projection.verifiedCheckIds, []);
  const reasons = projection.nonCurrentReasons.map((reason) => reason.code);
  assert.ok(reasons.includes('SOURCE_POSITION_NOT_FOR_THIS_JOB'));
});

test('D1: an absent or extra participant key in the result position is refused', () => {
  const absent = projectDemoStatus(
    input({ sourcePosition: { specRevision: SPEC_REVISION, sequences: { 'session.api': 4 } } }),
  );
  assert.equal(absent.current, false);
  assert.ok(absent.nonCurrentReasons.some((r) => r.code === 'SOURCE_POSITION_NOT_FOR_THIS_JOB'));
  assert.match(absent.nonCurrentReasons.map((r) => r.detail).join(' '), /omits job participant\(s\): session\.ui/);

  const extra = projectDemoStatus(
    input({
      sourcePosition: {
        specRevision: SPEC_REVISION,
        sequences: { 'session.api': 4, 'session.ui': 7, 'session.mobile': 1 },
      },
    }),
  );
  assert.equal(extra.current, false);
  assert.match(
    extra.nonCurrentReasons.map((r) => r.detail).join(' '),
    /names session\(s\) the job did not select: session\.mobile/,
  );
});

test('D1: a revision mismatch or an invalid sequence number in the result position is refused', () => {
  const revision = projectDemoStatus(
    input({ sourcePosition: { specRevision: SPEC_REVISION + 1, sequences: { 'session.api': 4, 'session.ui': 7 } } }),
  );
  assert.equal(revision.current, false);
  assert.ok(revision.nonCurrentReasons.some((r) => r.code === 'SOURCE_POSITION_NOT_FOR_THIS_JOB'));
  assert.match(revision.nonCurrentReasons.map((r) => r.detail).join(' '), /approved revision/);

  const invalid = projectDemoStatus(
    input({
      sourcePosition: { specRevision: SPEC_REVISION, sequences: { 'session.api': 4.5, 'session.ui': 7 } },
    }),
  );
  assert.equal(invalid.current, false);
  assert.match(invalid.nonCurrentReasons.map((r) => r.detail).join(' '), /non-negative safe integers/);
});

test('D1 control: an untouched, job-consistent position still verifies normally', () => {
  const projection = projectDemoStatus(input());
  assert.equal(projection.current, true, projection.nonCurrentReasons.map((r) => r.code).join(', '));
  assert.equal(projection.state, 'current_passed');
  assert.deepEqual(projection.verifiedCheckIds, ['check.email']);
  assert.deepEqual(projection.coveredAcceptanceIds, ['ac.email']);
  assert.deepEqual(projection.nonCurrentReasons, []);
});

test('D1: the latest admitted source is NOT bound to the job and is never rewritten', () => {
  // currentIdentity.sourcePosition is EXPECTED to be ahead of the job. It must stay a
  // separately supplied fact: still SOURCE_MOVED, never normalized into the job position.
  const ahead: DemoSourcePosition = { specRevision: SPEC_REVISION, sequences: { 'session.api': 9, 'session.ui': 7 } };
  const projection = projectDemoStatus(
    input({ currentIdentity: { candidateDigest: DIGEST, attemptId: 'attempt.1', ordinal: 1, sourcePosition: ahead } }),
  );
  assert.equal(projection.current, false);
  const reasons = projection.nonCurrentReasons.map((reason) => reason.code);
  assert.ok(reasons.includes('SOURCE_MOVED'), 'a genuinely newer admitted source is still SOURCE_MOVED');
  assert.equal(
    reasons.includes('SOURCE_POSITION_NOT_FOR_THIS_JOB'),
    false,
    'the result position is consistent with its job; only the latest source moved',
  );
  // The result's own position is reported unchanged, not rewritten.
  assert.deepEqual(projection.sourcePosition, POSITION);
});

test('the evidence-reference demo convention is deterministic and never carries raw output', () => {
  // Decided convention: no supplied reference composes runner://<digest>/<attempt>/<check>.
  // It identifies the stored evidence record; it asserts no log file, no endpoint and no
  // provenance. Raw stdout/stderr must never be passed as `logs`.
  const withoutLogs = projectDemoStatus(input());
  assert.equal(withoutLogs.logsRef, null, 'no reference was supplied, so none is reported');
  assert.equal(withoutLogs.current, true);
  assert.deepEqual(withoutLogs.verifiedCheckIds, ['check.email'], 'a missing reference alone must not refuse');
  const emitted = withoutLogs.analysis.findings;
  assert.ok(Array.isArray(emitted));

  const located = projectDemoStatus(
    input({
      result: {
        candidateDigest: DIGEST,
        attemptId: 'attempt.1',
        status: 'passed',
        checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }],
        logs: 'record://demo/attempt.1',
      },
    }),
  );
  assert.equal(located.logsRef, 'record://demo/attempt.1', 'a supplied bounded locator is used verbatim');
  assert.equal(located.current, true);
});
