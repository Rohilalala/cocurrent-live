// Connected demo-runner controls: submitted manifests -> private assembly ->
// exact materialization -> trusted verification -> REAL container execution.
//
// Fresh synthetic fixtures in this suite's own private roots. C1's integration
// worktree and runtime are never written. The trusted root is a private per-run
// copy of the tracked analysis fixtures; the profile is the tracked demo profile.
// Real-container cases run only when explicitly requested (`test:container`).
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createParticipantRepo, participantState, commitOnBranch } from '../proof/fixtures.mjs';
import { comparePathsByCodePoint } from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import {
  demoCandidateDigest, demoCheckProfileDigest, demoFixtureDigest, runDemoCandidate,
  DEMO_NODE_IMAGES, demoRuntimeViolation,
} from './demo-runner.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PROFILE = JSON.parse(readFileSync(path.join(REPO, 'demo/check-profile.json'), 'utf8'));
const IMAGE = 'node@sha256:e9b5516b06baeaea9a8e65a7aec6a85fbb960a30b52b66968f2c8092b3e2a3eb';
const IDS = { projectId: 'proj.pilot', epochId: 'epoch.demo' };
// Expected per-file digests come from the tracked runner fixture, not from the copied bytes.
const TRUSTED_INVENTORY = JSON.parse(readFileSync(
  path.join(REPO, 'apps/runner/src/fixtures/trusted-inventory-source.json'), 'utf8'))
  .inventory.map((f) => ({ path: f.path.slice('fixtures/'.length), sha256: f.sha256 }));
// A private trusted root per run, laid out as demo/prepare.mjs does. The subdirectory keeps
// default (non-0700) permissions so a container user can read its bind mount.
const TRUSTED_SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'demo-trusted-')));
const TRUSTED_ROOT = path.join(TRUSTED_SCRATCH, 'trusted');
for (const { path: rel } of TRUSTED_INVENTORY) {
  mkdirSync(path.dirname(path.join(TRUSTED_ROOT, rel)), { recursive: true });
  copyFileSync(path.join(REPO, 'packages/analysis/fixtures', rel), path.join(TRUSTED_ROOT, rel));
}
after(() => rmSync(TRUSTED_SCRATCH, { recursive: true, force: true }));

// Explicit opt-in: requested but unprepared fails loudly instead of skipping.
const CONTAINER_TESTS = process.env.COCURRENT_RUNNER_CONTAINER_TESTS === '1';
if (CONTAINER_TESTS && spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
  throw new Error(`COCURRENT_RUNNER_CONTAINER_TESTS=1 but Docker or ${IMAGE} is unavailable; run: docker pull ${IMAGE}`);
}
const containerSkip = CONTAINER_TESTS ? false
  : 'real container case; run `pnpm --filter @cocurrent/runner test:container`';

/**
 * The account fixture the trusted harness expects.
 *
 * The approved contract is quoted in the trusted source:
 *   PATCH /account/email; 200 {userId:string,email:string};
 *   422 {code:"INVALID_EMAIL",field:"email"}
 * so a compatible producer must carry userId on success and the fixed code and
 * field on rejection. The broken variant drops `email` from the success body,
 * which is exactly the missing-email defect the demo is meant to catch.
 */
const COMPATIBLE_PRODUCER = `export function updateEmail(input) {
  const email = typeof input?.email === 'string' ? input.email : '';
  if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1', email } };
}
`;
const BROKEN_PRODUCER = COMPATIBLE_PRODUCER.replace(
  "return { status: 200, body: { userId: 'user-1', email } };",
  "return { status: 200, body: { userId: 'user-1' } };");

function readTrusted(rel) {
  return readFileSync(path.join(TRUSTED_ROOT, rel), 'utf8');
}

/** Renders exactly the trusted literals the scenario expects. */
const CONSUMER = `export function renderAccountEmail(response) {
  if (response.status === 200) {
    if (typeof response.body?.email !== 'string') throw new Error('CONTRACT_FIELD_MISSING:email');
    return 'Email updated to ' + response.body.email;
  }
  return 'Invalid email; the field stays editable.';
}
`;

let counter = 0;

function scenario() {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'demo-run-')));
  const src = createParticipantRepo(path.join(scratch, 'baseline'), {
    'src/producer.ts': COMPATIBLE_PRODUCER,
    'src/consumer.ts': CONSUMER,
    'package.json': '{ "name": "candidate", "type": "module" }\n',
  });
  return { scratch, src, baseCommit: src.baseCommit };
}

/** Build one full manifest plus its blobs directory, as the companion would. */
function submitSnapshot(s, sessionId, changes, sequence = 1) {
  const blobsDir = path.join(s.scratch, `blobs-${counter += 1}`);
  mkdirSync(blobsDir, { recursive: true });
  const files = [];
  for (const [rel, content] of Object.entries(changes)) {
    const bytes = Buffer.from(content);
    const digest = sha256Hex(bytes);
    writeFileSync(path.join(blobsDir, digest), bytes);
    files.push({ path: rel, operation: 'upsert', sha256: digest, size: bytes.byteLength, mode: '100644' });
  }
  files.sort((a, b) => comparePathsByCodePoint(a.path, b.path));
  const manifest = {
    protocolVersion: '0.2.0', ...IDS, sessionId, baseCommit: s.baseCommit,
    sequence, specRevision: 1, intentRevision: 1, manifestHash: '', files,
  };
  manifest.manifestHash = manifestHash(manifest);
  return { manifest, blobsDir };
}

function jobFor(s, snapshots) {
  return {
    policyVersion: '0.2.0', ...IDS, baseCommit: s.baseCommit, specRevision: 1,
    checkProfileDigest: '0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387',
    runnerImageDigest: PROFILE.runnerImageDigest,
    imageIdentityKind: 'registry-manifest',
    participants: snapshots.map(({ manifest }) => ({
      sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: manifest.sequence,
    })),
  };
}

const run = (s, snapshots, over = {}) => runDemoCandidate({
  job: jobFor(s, snapshots),
  attemptId: `attempt-${counter += 1}`,
  snapshots,
  baselineRepository: s.src.repoPath,
  privateRoot: path.join(s.scratch, `private-${counter}`),
  trustedRoot: TRUSTED_ROOT,
  profile: PROFILE,
  imageRef: IMAGE,
  trustedInventory: TRUSTED_INVENTORY,
  ...over,
});

// ---------------------------------------------------------------------------
/** Fails the test if a container is ever planned for a candidate that must be refused. */
const forbidden = () => { throw new Error('no container may be created for a refused candidate'); };
/** The same guard for a profile that must be refused. */
const forbiddenProfile = () => { throw new Error('no container may be created for a refused profile'); };

describe('demo runner: real container execution', { skip: containerSkip }, () => {
  test('two submitted manifests assemble and the trusted check PASSES', async () => {
    const s = scenario();
    try {
      const a = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const b = submitSnapshot(s, 'session.ui', { 'src/consumer.ts': CONSUMER });
      const before = participantState(s.src.repoPath);

      const result = await run(s, [a, b]);
      assert.equal(result.status, 'passed', `expected pass, got ${result.status}: ${result.logs}`);
      assert.equal(result.checks[0].checkId, 'check.email');
      assert.equal(result.checks[0].result, 'passed');
      assert.equal(result.checks[0].exitCode, 0);
      assert.match(result.candidateDigest, /^[a-f0-9]{64}$/);
      assert.ok(result.assembledTree);
      // Trusted harness facts, not a candidate-written file.
      assert.match(result.logs, /trustedHarness/);

      assert.deepEqual(participantState(s.src.repoPath), before,
        'the participant repository must be untouched');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a different-file missing-email change FAILS, and restoring it passes again', async () => {
    const s = scenario();
    try {
      const broken = submitSnapshot(s, 'session.api', { 'src/producer.ts': BROKEN_PRODUCER });
      const failed = await run(s, [broken]);
      assert.equal(failed.status, 'failed', `expected failure, got ${failed.status}: ${failed.logs}`);
      assert.equal(failed.checks[0].result, 'failed');
      assert.notEqual(failed.checks[0].exitCode, 0);

      const restored = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER }, 2);
      const passed = await run(s, [restored]);
      assert.equal(passed.status, 'passed', `expected restored pass, got ${passed.status}: ${passed.logs}`);
      assert.notEqual(passed.candidateDigest, failed.candidateDigest,
        'a different source position must yield a different candidate identity');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('candidate script tampering cannot turn a broken candidate into a pass', async () => {
    const s = scenario();
    try {
      // The candidate rewrites its own package scripts AND drops a result file
      // claiming success. The trusted harness argv is fixed by the profile, so
      // neither is consulted.
      const tampered = submitSnapshot(s, 'session.api', {
        'src/producer.ts': BROKEN_PRODUCER,
        'package.json': '{ "name": "candidate", "type": "module", "scripts": { "test": "exit 0" } }\n',
        'evidence/claimed-result.json': '{ "result": "passed", "exitCode": 0 }\n',
      });
      const result = await run(s, [tampered]);
      assert.equal(result.status, 'failed',
        `tampering must not bypass the trusted check, got ${result.status}: ${result.logs}`);
      assert.notEqual(result.checks[0].exitCode, 0);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an explicit cancellation before execution stops the flow', async () => {
    const s = scenario();
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await run(s, [submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER })],
        { signal: controller.signal });
      assert.equal(result.status, 'cancelled');
      assert.deepEqual(result.checks, []);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('demo runner: refusals happen before any container is created', () => {

  test('a wrong blob digest is refused before execution', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // Corrupt the blob so its content no longer hashes to its name.
      const digest = snap.manifest.files[0].sha256;
      writeFileSync(path.join(snap.blobsDir, digest), 'corrupted\n');
      const result = await run(s, [snap], { containerRunner: forbidden });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /does not hash to its name/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a declared length that disagrees with the blob is refused', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      snap.manifest.files[0].size += 1;
      snap.manifest.manifestHash = manifestHash(snap.manifest);
      const job = jobFor(s, [snap]);
      const result = await runDemoCandidate({
        job, attemptId: 'attempt-len', snapshots: [snap], baselineRepository: s.src.repoPath,
        privateRoot: path.join(s.scratch, 'private-len'), trustedRoot: TRUSTED_ROOT,
        profile: PROFILE, imageRef: IMAGE, trustedInventory: TRUSTED_INVENTORY, containerRunner: forbidden,
      });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /bytes, blob holds/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a manifest the job did not select is refused', async () => {
    const s = scenario();
    try {
      const selected = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const other = submitSnapshot(s, 'session.ui', { 'src/consumer.ts': CONSUMER });
      const result = await runDemoCandidate({
        job: jobFor(s, [selected]), attemptId: 'attempt-unselected', snapshots: [other],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, 'private-unsel'),
        trustedRoot: TRUSTED_ROOT, profile: PROFILE, imageRef: IMAGE,
        trustedInventory: TRUSTED_INVENTORY, containerRunner: forbidden,
      });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /is not one selected for this check/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a profile whose image does not match the job is refused', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const result = await run(s, [snap], {
        profile: { ...PROFILE, runnerImageDigest: `sha256:${'0'.repeat(64)}` },
        containerRunner: forbidden,
      });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /names another image/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a fixtureDigest that does not bind the trusted tree is refused', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // Recompute the job digest too, so the pair is self-consistent and the
      // profile-digest gate passes. What must refuse here is the fixture
      // digest failing to bind the trusted tree actually presented.
      const profile = { ...PROFILE, fixtureDigest: 'f'.repeat(64) };
      const result = await runDemoCandidate({
        job: { ...jobFor(s, [snap]), checkProfileDigest: demoCheckProfileDigest(profile) },
        attemptId: 'attempt-fixture', snapshots: [snap], baselineRepository: s.src.repoPath,
        privateRoot: path.join(s.scratch, 'priv-fixture'), trustedRoot: TRUSTED_ROOT,
        profile, imageRef: IMAGE, trustedInventory: TRUSTED_INVENTORY, containerRunner: forbidden,
      });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /fixtureDigest does not match/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a trusted root that does not verify is refused', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // A copy of the trusted layout with one file altered. The coordinator's
      // own trusted root is never written.
      const localTrusted = path.join(s.scratch, 'trusted-copy');
      mkdirSync(path.join(localTrusted, 'account'), { recursive: true });
      mkdirSync(path.join(localTrusted, 'trusted-check/harness'), { recursive: true });
      writeFileSync(path.join(localTrusted, 'account/contract.ts'), readTrusted('account/contract.ts'));
      writeFileSync(path.join(localTrusted, 'account/scenario.ts'), 'tampered\n');
      writeFileSync(path.join(localTrusted, 'trusted-check/harness/run-check.mjs'),
        readTrusted('trusted-check/harness/run-check.mjs'));
      const result = await run(s, [snap], { trustedRoot: localTrusted, containerRunner: forbidden });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /are not the approved ones|fixtureDigest does not match/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a same-file conflict yields no runnable tree and never executes', async () => {
    const s = scenario();
    try {
      const a = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER.replace('422', '400') });
      const b = submitSnapshot(s, 'session.ui', { 'src/producer.ts': COMPATIBLE_PRODUCER.replace('422', '409') });
      const result = await run(s, [a, b], { containerRunner: forbidden });
      assert.equal(result.status, 'conflict');
      assert.equal(result.assembledTree, undefined, 'a conflict must expose no runnable tree');
      assert.deepEqual(result.checks, []);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the candidate digest derives from the job and is stable', () => {
    const s = scenario();
    try {
      const a = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const b = submitSnapshot(s, 'session.ui', { 'src/consumer.ts': CONSUMER });
      const job = jobFor(s, [a, b]);
      const reordered = { ...job, participants: [...job.participants].toReversed() };
      assert.equal(demoCandidateDigest(job), demoCandidateDigest(reordered),
        'participant submission order must not change identity');
      assert.notEqual(demoCandidateDigest(job),
        demoCandidateDigest({ ...job, specRevision: 2 }),
        'a changed input must change identity');
      assert.equal(Object.hasOwn(job, 'candidateDigest'), false,
        'RunnerJob carries no candidateDigest property; it is derived');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the demo fixture digest matches the coordinator-published value', () => {
    assert.equal(demoFixtureDigest([
      { path: 'account/contract.ts', sha256: '112e396dbad9a7eec83545c0cad49ba17e8c13cd5611c5c5452bb6b258aa0e57' },
      { path: 'account/scenario.ts', sha256: 'e839c40fff1266aa8ae38abebbaea46119d00467244f0a4638b2e8dc50d4637c' },
      { path: 'trusted-check/harness/run-check.mjs', sha256: 'dd42a7e27d4f6e03ae21ab53c58119c7039996e960e86532b4201da55878c6c9' },
    ]), 'ef166997aaa2da5d4f44b1a2f5cdf850263c567552b0cabf5b5f6c0c9af6d38e');
  });
});

// ---------------------------------------------------------------------------
describe('exact selected inputs: a bijection, not a membership test', () => {

  /** A job selecting BOTH sessions, as the demo does. */
  function bothSelected(s) {
    const api = submitSnapshot(s, 'session.api', { 'src/producer.ts': BROKEN_PRODUCER });
    const ui = submitSnapshot(s, 'session.ui', { 'src/consumer.ts': CONSUMER });
    return { api, ui, job: jobFor(s, [api, ui]) };
  }

  const runWith = (s, job, snapshots, over = {}) => runDemoCandidate({
    job, attemptId: `attempt-${counter += 1}`, snapshots,
    baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-${counter}`),
    trustedRoot: TRUSTED_ROOT, profile: PROFILE, imageRef: IMAGE,
    trustedInventory: TRUSTED_INVENTORY, containerRunner: forbidden, ...over,
  });

  test('omitting a selected participant is refused, not silently executed', async () => {
    const s = scenario();
    try {
      const { ui, job } = bothSelected(s);
      // The defect: submitting UI only executed the UI-only tree and reported a
      // pass under the same job-derived candidate identity as the broken pair.
      const result = await runWith(s, job, [ui]);
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /nothing was received from session\.api/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an extra or duplicated submission is refused', async () => {
    const s = scenario();
    try {
      const { api, ui, job } = bothSelected(s);
      const duplicated = await runWith(s, job, [api, ui, ui]);
      assert.equal(duplicated.status, 'setup_required');
      assert.match(duplicated.setupReason, /is not one selected for this check/);

      const extra = submitSnapshot(s, 'session.docs', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const withExtra = await runWith(s, job, [api, ui, extra]);
      assert.equal(withExtra.status, 'setup_required');
      assert.match(withExtra.setupReason, /is not one selected for this check/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a wrong session or sequence in the selection is refused', async () => {
    const s = scenario();
    try {
      const { api, ui, job } = bothSelected(s);
      // Same manifest hash, but the job claims a different sequence.
      const wrongSequence = {
        ...job,
        participants: job.participants.map((p) =>
          p.sessionId === 'session.api' ? { ...p, sequence: p.sequence + 1 } : p),
      };
      const bySequence = await runWith(s, wrongSequence, [api, ui]);
      assert.equal(bySequence.status, 'setup_required');
      assert.match(bySequence.setupReason, /is not one selected for this check/);

      const wrongSession = {
        ...job,
        participants: job.participants.map((p) =>
          p.sessionId === 'session.api' ? { ...p, sessionId: 'session.other' } : p),
      };
      const bySession = await runWith(s, wrongSession, [api, ui]);
      assert.equal(bySession.status, 'setup_required');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a manifest whose spec revision contradicts the job is refused', async () => {
    const s = scenario();
    try {
      const api = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const job = { ...jobFor(s, [api]), specRevision: 2 };
      const result = await runWith(s, job, [api]);
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /has specRevision .* and the room is at/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a reordered but complete selection is accepted', async () => {
    const s = scenario();
    try {
      const { api, ui, job } = bothSelected(s);
      let planned = null;
      const spy = (plan) => {
        planned = plan;
        return { started: true, exitCode: 1, stdout: '{}', stderr: '', termination: null,
          truncated: false, containerId: 'spy', cleanupFailed: false };
      };
      const result = await runWith(s, job, [ui, api], { containerRunner: spy });
      assert.notEqual(result.status, 'setup_required', `unexpected refusal: ${result.setupReason}`);
      assert.ok(planned, 'submission order must not block a complete selection');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('actual profile binding', () => {
  const runWith = (s, over) => run(s,
    [submitSnapshot(s, 'session.api', { 'src/producer.ts': BROKEN_PRODUCER })],
    { containerRunner: forbiddenProfile, ...over });

  test('the supplied profile must hash to the digest the job pins', async () => {
    const s = scenario();
    try {
      // The defect: the job digest stayed fixed while argv was swapped for a
      // harmless command, and broken source reported a pass.
      const substituted = {
        ...PROFILE,
        commands: [{ ...PROFILE.commands[0], argv: ['-e', 'process.exit(0)'] }],
      };
      const result = await runWith(s, { profile: substituted });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /not the one approved for this room/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an all-zero job digest is refused rather than ignored', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': BROKEN_PRODUCER });
      const result = await runDemoCandidate({
        job: { ...jobFor(s, [snap]), checkProfileDigest: '0'.repeat(64) },
        attemptId: 'attempt-zero', snapshots: [snap], baselineRepository: s.src.repoPath,
        privateRoot: path.join(s.scratch, 'priv-zero'), trustedRoot: TRUSTED_ROOT,
        profile: PROFILE, imageRef: IMAGE, trustedInventory: TRUSTED_INVENTORY,
        containerRunner: forbidden,
      });
      assert.equal(result.status, 'setup_required');
      assert.match(result.setupReason, /not the one approved for this room/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a self-consistent but weakened profile is still refused', async () => {
    const s = scenario();
    try {
      // Both the profile AND the job digest are recomputed, so the pair agrees.
      // The CLOSED demo shape is what refuses it. A network-enabled control is
      // never executed: this is a pre-execution refusal.
      for (const weakened of [
        { limits: { ...PROFILE.limits, network: 'bridge' } },
        { limits: { ...PROFILE.limits, readOnlyRootfs: 'false' } },
        { limits: { ...PROFILE.limits, capDrop: 'NONE' } },
        { limits: { ...PROFILE.limits, user: '0:0' } },
        { limits: { ...PROFILE.limits, memoryBytes: 4294967297 } },
        { commands: [{ ...PROFILE.commands[0], executable: '/bin/sh' }] },
      ]) {
        const profile = { ...PROFILE, ...weakened };
        const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': BROKEN_PRODUCER });
        const result = await runDemoCandidate({
          job: { ...jobFor(s, [snap]), checkProfileDigest: demoCheckProfileDigest(profile) },
          attemptId: `attempt-weak-${counter += 1}`, snapshots: [snap],
          baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-weak-${counter}`),
          trustedRoot: TRUSTED_ROOT, profile, imageRef: IMAGE,
          trustedInventory: TRUSTED_INVENTORY, containerRunner: forbidden,
        });
        assert.equal(result.status, 'setup_required', JSON.stringify(weakened));
        assert.match(result.setupReason, /^the check .*the operator needs/);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the demo profile digest matches the published value', () => {
    assert.equal(demoCheckProfileDigest(PROFILE),
      '0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387');
  });
});

// ---------------------------------------------------------------------------
describe('nonblocking execution and real mid-run cancellation',
  { skip: containerSkip }, () => {
  test('a timer fires DURING execution and a mid-run abort stops the owned container', async () => {
    const s = scenario();
    try {
      // A candidate that would otherwise run to the container deadline.
      const spinner = submitSnapshot(s, 'session.api', {
        'src/producer.ts': 'export function updateEmail() { while (true) {} }\n',
      });
      // A unique attempt id so the container probe and the survivor check below
      // cannot be confused by a container belonging to a test running in parallel.
      const attemptId = `cancel-${process.pid}-${counter += 1}`;
      const controller = new AbortController();
      let heartbeats = 0;
      const beat = setInterval(() => { heartbeats += 1; }, 20);

      // The abort fires only once the owned container actually exists, so this
      // is a real mid-run cancellation rather than a refusal before creation.
      // The probe is asynchronous: a blocking one would corrupt the very
      // responsiveness it is running alongside to measure.
      let sawContainer = false;
      let cancelled = false;
      const cancel = () => { if (!cancelled) { cancelled = true; controller.abort(); } };
      const watch = setInterval(() => {
        if (cancelled) return;
        const probe = spawn('docker', ['ps', '-q', '--filter', `name=cc-demo-${attemptId}`]);
        let out = '';
        probe.stdout.on('data', (chunk) => { out += chunk; });
        probe.on('error', () => {});
        probe.on('close', () => { if (out.trim() !== '') { sawContainer = true; cancel(); } });
      }, 25);
      // A backstop, so a container that never appears fails this test rather
      // than silently letting it run to the container deadline.
      const backstop = setTimeout(cancel, 6000);

      const startedAt = Date.now();
      const result = await runDemoCandidate({
        job: jobFor(s, [spinner]), attemptId, snapshots: [spinner],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-${attemptId}`),
        trustedRoot: TRUSTED_ROOT, profile: PROFILE, imageRef: IMAGE,
        trustedInventory: TRUSTED_INVENTORY, signal: controller.signal,
      });
      const elapsed = Date.now() - startedAt;
      clearInterval(beat); clearInterval(watch); clearTimeout(backstop);

      // The defect: spawnSync held the loop, so the timer never fired and the
      // run took the full container deadline.
      assert.ok(heartbeats > 3, `the event loop must stay responsive; only ${heartbeats} heartbeats`);
      assert.ok(sawContainer, 'the container must have been created, or nothing mid-run was cancelled');
      assert.ok(elapsed < 9000, `cancellation must not wait for the deadline, took ${elapsed}ms`);
      assert.ok(['cancelled', 'incomplete'].includes(result.status), `unexpected status ${result.status}`);
      assert.ok(!result.checks.some((c) => c.result === 'passed'), 'a cancelled run is never a pass');

      // No owned container survives.
      const survivors = spawnSync('docker', ['ps', '-aq', '--filter', `name=cc-demo-${attemptId}`],
        { encoding: 'utf8' }).stdout.trim();
      assert.equal(survivors, '', `this invocation's containers survived: ${survivors}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a container deadline terminates the owned container and reports incomplete', async () => {
    const s = scenario();
    try {
      const spinner = submitSnapshot(s, 'session.api', {
        'src/producer.ts': 'export function updateEmail() { while (true) {} }\n',
      });
      // A short deadline, with the job digest recomputed so the pair stays
      // consistent and the deadline is what actually terminates the run.
      const profile = { ...PROFILE, limits: { ...PROFILE.limits, timeoutMs: 2000 } };
      const startedAt = Date.now();
      const result = await runDemoCandidate({
        job: { ...jobFor(s, [spinner]), checkProfileDigest: demoCheckProfileDigest(profile) },
        attemptId: `attempt-deadline-${counter += 1}`, snapshots: [spinner],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-deadline-${counter}`),
        trustedRoot: TRUSTED_ROOT, profile, imageRef: IMAGE, trustedInventory: TRUSTED_INVENTORY,
      });
      const elapsed = Date.now() - startedAt;

      assert.equal(result.status, 'incomplete', `expected incomplete, got ${result.status}: ${result.logs}`);
      assert.equal(result.checks[0].termination, 'timeout');
      assert.notEqual(result.checks[0].result, 'passed');
      assert.ok(elapsed < 9000, `the deadline must bound the run, took ${elapsed}ms`);

      const survivors = spawnSync('docker', ['ps', '-aq', '--filter',
        `name=cc-demo-attempt-deadline-`], { encoding: 'utf8' }).stdout.trim();
      assert.equal(survivors, '', `this invocation's containers survived: ${survivors}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// C2 deployment controls: metadata/plan seams are distinct from real containers.
describe('deployment: pinned platforms and resource plans', () => {
  test('baseline imports exact B from a differently named, advanced branch', async () => {
    const s = scenario();
    try {
      const renamed = spawnSync('git', ['-C', s.src.repoPath, 'branch', '-m', 'demo/baseline']);
      assert.equal(renamed.status, 0);
      commitOnBranch(s.src.repoPath, 'demo/baseline', { 'new-tip-only.txt': 'not in B' }, 'advance tip');
      const before = participantState(s.src.repoPath);
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      let planned = false;
      const result = await run(s, [snap], { containerRunner: (plan) => {
        planned = true;
        const mount = plan.createArgv.find((v) => v.includes('dst=/candidate,readonly'));
        const candidateDir = mount.slice('type=bind,src='.length).split(',dst=')[0];
        assert.equal(existsSync(path.join(candidateDir, 'new-tip-only.txt')), false);
        return { started: false, exitCode: null, stdout: '', stderr: 'plan only', termination: 'test',
          truncated: false, containerId: null, cleanupFailed: false };
      } });
      assert.ok(planned, result.setupReason);
      assert.deepEqual(participantState(s.src.repoPath), before);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('metadata admits both supported architectures and rejects mismatches', () => {
    assert.equal(demoRuntimeViolation('linux/amd64', 'linux/x86_64', 'linux/amd64'), null);
    assert.equal(demoRuntimeViolation('linux/arm64', 'linux/aarch64', 'linux/arm64'), null);
    assert.match(demoRuntimeViolation('linux/amd64', 'linux/arm64', 'linux/amd64'), /daemon/);
    assert.match(demoRuntimeViolation('linux/amd64', 'linux/amd64', 'linux/arm64'), /image/);
    assert.match(demoRuntimeViolation('linux/amd64', '', 'linux/amd64'), /daemon/);
    assert.match(demoRuntimeViolation('windows/amd64', 'windows/amd64', 'windows/amd64'), /unsupported/);
  });

  for (const platform of ['linux/arm64', 'linux/amd64']) {
    test(`${platform} exact image and non-MiB resource bytes survive the plan`, async () => {
      const s = scenario();
      try {
        const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
        const profile = { ...PROFILE, runnerImageDigest: DEMO_NODE_IMAGES[platform],
          limits: { ...PROFILE.limits, platform, memoryBytes: 268435455, tmpfsBytes: 16777215 } };
        const job = { ...jobFor(s, [snap]), runnerImageDigest: profile.runnerImageDigest,
          checkProfileDigest: demoCheckProfileDigest(profile) };
        let planned;
        const result = await run(s, [snap], { job, profile, imageRef: `node@${profile.runnerImageDigest}`,
          containerRunner: (plan) => {
            planned = plan;
            return { started: false, exitCode: null, stdout: '', stderr: 'plan only', termination: 'test',
              truncated: false, containerId: null, cleanupFailed: false };
          } });
        assert.equal(result.status, 'setup_required');
        assert.ok(planned, result.setupReason);
        assert.equal(planned.platform, platform);
        assert.equal(planned.createArgv[planned.createArgv.indexOf('--memory') + 1], '268435455');
        assert.ok(planned.createArgv.includes('/tmp:rw,nosuid,nodev,noexec,size=16777215,mode=1777'));
        assert.ok(planned.createArgv.includes('none'));
      } finally { rmSync(s.scratch, { recursive: true, force: true }); }
    });
  }

  for (const change of [
    { memoryBytes: 1 }, { tmpfsBytes: 1 }, { memoryBytes: 6291455 }, { tmpfsBytes: 4095 },
    { platform: 'linux/ppc64le' },
  ]) {
    test(`invalid profile refuses before execution: ${JSON.stringify(change)}`, async () => {
      const s = scenario();
      try {
        const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
        const profile = { ...PROFILE, limits: { ...PROFILE.limits, ...change } };
        const job = { ...jobFor(s, [snap]), checkProfileDigest: demoCheckProfileDigest(profile) };
        const result = await run(s, [snap], { job, profile, containerRunner: forbidden });
        assert.equal(result.status, 'setup_required');
        assert.match(result.setupReason, /limit (memory|tmpfs)Bytes must be|platform must be|names a platform|unsupported platform/);
      } finally { rmSync(s.scratch, { recursive: true, force: true }); }
    });
  }

  test('a tag or embedded digest cannot substitute for the exact image suffix', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      for (const imageRef of ['node:24.20.0', `${IMAGE}bad`, `wrong@${IMAGE}`]) {
        const result = await run(s, [snap], { imageRef, containerRunner: forbidden });
        assert.equal(result.status, 'setup_required');
        assert.match(result.setupReason, /imageRef/);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('combined multibyte logs and cleanup markers fit one public budget (seam)', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const result = await run(s, [snap], { containerRunner: () => ({
        started: true, exitCode: 1, stdout: '😀'.repeat(20000), stderr: '界'.repeat(30000),
        termination: null, truncated: true, containerId: 'test-only', cleanupFailed: true,
      }) });
      assert.equal(result.status, 'failed');
      assert.ok(Buffer.byteLength(result.logs) <= Number(PROFILE.limits.maxOutputBytes));
      assert.ok(!result.logs.includes('\ufffd'));
      assert.match(result.logs, /output truncated/);
      assert.match(result.logs, /cleanup did not complete/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

describe('deployment: actual constrained-container output limits', { skip: containerSkip }, () => {
  for (const [label, emitted] of [
    ['stdout', "writeSync(1, 'x'.repeat(70000));"],
    ['stderr', "writeSync(2, 'y'.repeat(70000));"],
    ['mixed', "writeSync(1, 'x'.repeat(70000)); writeSync(2, 'y'.repeat(70000));"],
    ['multibyte', "writeSync(1, '😀'.repeat(20000)); writeSync(2, '界'.repeat(30000));"],
  ]) {
    test(`${label} preserves actual exit zero while clipping retained logs`, async () => {
      const s = scenario();
      try {
        const snap = submitSnapshot(s, 'session.api', {
          'src/producer.ts': `import { writeSync } from 'node:fs';\n${emitted}\n${COMPATIBLE_PRODUCER}`,
        });
        const result = await run(s, [snap]);
        assert.equal(result.status, 'passed', result.setupReason ?? result.logs);
        assert.equal(result.checks[0].exitCode, 0);
        assert.ok(Buffer.byteLength(result.logs) <= Number(PROFILE.limits.maxOutputBytes));
        assert.match(result.logs, /output truncated/);
      } finally { rmSync(s.scratch, { recursive: true, force: true }); }
    });
  }
});


// ---------------------------------------------------------------------------
// Server-readiness additions. These cover container-boundary behaviour the
// existing suite did not reach: what the DAEMON actually applied (not what the
// argument builder requested), image-identity strength, the output cap and a
// blob that is missing rather than merely wrong.
// ---------------------------------------------------------------------------
describe('observed container settings, not just the requested argv',
  { skip: containerSkip }, () => {
  test('the daemon applies the isolation the profile asked for', async () => {
    const s = scenario();
    try {
      const spinner = submitSnapshot(s, 'session.api', {
        'src/producer.ts': 'export function updateEmail() { while (true) {} }\n',
      });
      const attemptId = `observed-${process.pid}-${counter += 1}`;
      const controller = new AbortController();

      // Inspect the REAL container while it runs. An argv assertion proves only
      // what was requested; only inspect proves what the daemon applied.
      let observed = null;
      const watch = setInterval(() => {
        if (observed) return;
        const ids = spawnSync('docker', ['ps', '-q', '--filter', `name=cc-demo-${attemptId}`],
          { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
        if (ids.length === 0) return;
        const raw = spawnSync('docker', ['inspect', ids[0]], { encoding: 'utf8' }).stdout;
        try { observed = JSON.parse(raw)[0]; } catch { /* mid-teardown */ }
        if (observed) controller.abort();
      }, 25);
      const backstop = setTimeout(() => controller.abort(), 8000);

      await runDemoCandidate({
        job: jobFor(s, [spinner]), attemptId, snapshots: [spinner],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-${attemptId}`),
        trustedRoot: TRUSTED_ROOT, profile: PROFILE, imageRef: IMAGE,
        trustedInventory: TRUSTED_INVENTORY, signal: controller.signal,
      });
      clearInterval(watch); clearTimeout(backstop);

      assert.ok(observed, 'the running container must have been observed');
      const host = observed.HostConfig;
      assert.equal(host.NetworkMode, 'none', 'no network may be attached');
      assert.deepEqual(Object.keys(observed.NetworkSettings.Networks ?? {}), ['none']);
      // Docker 29 omits IPAddress entirely for a none-network container rather
      // than reporting an empty string; both mean no address.
      const addr = observed.NetworkSettings.IPAddress;
      assert.ok(addr === '' || addr == null, `a none-network container has no address, saw ${addr}`);
      assert.equal(observed.Config.User, '1000:1000', 'must not run as root');
      assert.equal(host.ReadonlyRootfs, true);
      assert.deepEqual(host.CapDrop, ['ALL']);
      assert.equal(host.CapAdd == null || host.CapAdd.length === 0, true, 'no capability may be added back');
      assert.ok((host.SecurityOpt ?? []).includes('no-new-privileges'));
      assert.equal(host.Privileged, false);
      assert.equal(host.Memory, PROFILE.limits.memoryBytes);
      assert.equal(host.PidsLimit, PROFILE.limits.pids);

      // Neither mount is writable, and the Docker socket is never exposed.
      const mounts = observed.Mounts ?? [];
      assert.equal(mounts.length, 2, `expected exactly the candidate and trusted mounts, saw ${mounts.length}`);
      for (const m of mounts) {
        assert.equal(m.RW, false, `${m.Destination} must be mounted read-only`);
      }
      assert.equal(mounts.some((m) => `${m.Source}${m.Destination}`.includes('docker.sock')), false,
        'the Docker socket must never be mounted into a candidate container');

      // No credential-shaped variable is handed to candidate code.
      const envKeys = (observed.Config.Env ?? []).map((e) => String(e).split('=')[0]);
      const leaked = envKeys.filter((k) => /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AWS_|GITHUB/i.test(k));
      assert.deepEqual(leaked, [], `credential-shaped environment reached the container: ${leaked}`);

      const survivors = spawnSync('docker', ['ps', '-aq', '--filter', `name=cc-demo-${attemptId}`],
        { encoding: 'utf8' }).stdout.trim();
      assert.equal(survivors, '', `this invocation's containers survived: ${survivors}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

describe('image identity must be immutable', () => {
  test('a mutable TAG carrying the digest as a substring is refused', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // `myrepo/sha256:<hex>` is a REPOSITORY plus a mutable TAG, not a digest
      // reference, yet it contains the pinned digest as a literal substring.
      // With `--pull never` it resolves to whatever local image holds that tag.
      const digest = String(PROFILE.runnerImageDigest);
      const mutableRef = `myrepo/${digest.replace(':', ':')}`;
      assert.ok(mutableRef.includes(digest), 'the crafted ref must contain the digest substring');
      assert.ok(!mutableRef.includes('@'), 'the crafted ref must not be a digest reference');

      const result = await run(s, [snap], { imageRef: mutableRef, containerRunner: forbidden });
      assert.equal(result.status, 'setup_required',
        'a mutable tag reference must never satisfy an immutable image pin');
      assert.match(result.setupReason, /image/i);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

describe('output cap and missing inputs', () => {
  test('output beyond the cap is truncated and marked, never silently dropped', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // A deliberately tiny cap, with the job digest recomputed so the pair
      // stays consistent and the cap is what actually acts.
      const profile = { ...PROFILE, limits: { ...PROFILE.limits, maxOutputBytes: 16 } };
      let seen = null;
      const spy = (plan) => {
        seen = plan;
        return { started: true, exitCode: 0, stdout: 'x'.repeat(4096), stderr: '',
                 termination: null, truncated: true, containerId: 'spy', cleanupFailed: false };
      };
      const result = await runDemoCandidate({
        job: { ...jobFor(s, [snap]), checkProfileDigest: demoCheckProfileDigest(profile) },
        attemptId: `attempt-cap-${counter += 1}`, snapshots: [snap],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-cap-${counter}`),
        trustedRoot: TRUSTED_ROOT, profile, imageRef: IMAGE,
        trustedInventory: TRUSTED_INVENTORY, containerRunner: spy,
      });
      assert.equal(seen?.maxOutputBytes, 16, 'the profile cap must reach the container plan');
      assert.match(result.logs, /truncated/, 'truncation must be visible in the reported logs');
      assert.ok(Buffer.byteLength(result.logs) <= 16, 'the marker must fit the same byte budget');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a blob that is missing entirely is refused before execution', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // Absent, not corrupted: an unreadable input must never be treated as empty.
      rmSync(path.join(snap.blobsDir, snap.manifest.files[0].sha256));
      const result = await run(s, [snap], { containerRunner: forbidden });
      assert.equal(result.status, 'setup_required');
      assert.ok(result.setupReason, 'a missing blob must name a reason');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

describe('corrupted identity and superseded queued work', () => {
  test('a manifest whose content no longer matches its declared hash is refused cleanly', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      // Corrupt the CONTENT after hashing and leave the declared hash stale, so
      // the job's selection tuple still matches while the manifest lies about
      // itself. The declared size is kept consistent with the new bytes so the
      // length gate cannot be what refuses.
      const bytes = Buffer.from('export const tampered = 1;\n');
      const digest = sha256Hex(bytes);
      writeFileSync(path.join(snap.blobsDir, digest), bytes);
      snap.manifest.files[0].sha256 = digest;
      snap.manifest.files[0].size = bytes.byteLength;

      const result = await run(s, [snap], { containerRunner: forbidden });
      // The contract is a REFUSAL, not a thrown TypeError escaping to the caller.
      assert.equal(result.status, 'setup_required',
        `a self-inconsistent manifest must refuse, got ${result.status}`);
      assert.ok(result.setupReason, 'the refusal must name a reason');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a candidate superseded BEFORE the flow starts creates no container', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const controller = new AbortController();
      controller.abort();
      const result = await run(s, [snap], { signal: controller.signal, containerRunner: forbidden });
      assert.equal(result.status, 'cancelled');
      assert.deepEqual(result.checks, []);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a timer keeps firing THROUGHOUT preparation, before any container', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });

      // The regression this replaces asserted the opposite: that zero timers ran
      // before the container stage. Preparation now hands the loop back, so a
      // scheduler's timer -- and therefore a supersede -- is deliverable while
      // admission, assembly, materialization and trusted verification run.
      let heartbeats = 0;
      const beat = setInterval(() => { heartbeats += 1; }, 1);

      let heartbeatsAtContainer = null;
      const spy = () => {
        heartbeatsAtContainer = heartbeats;
        return { started: true, exitCode: 0, stdout: '{}', stderr: '', termination: null,
                 truncated: false, containerId: 'spy', cleanupFailed: false };
      };
      const result = await run(s, [snap], { containerRunner: spy });
      clearInterval(beat);

      assert.notEqual(result.status, 'cancelled', 'this case must run to completion');
      assert.ok(heartbeatsAtContainer !== null, 'preparation must reach the container stage');
      assert.ok(heartbeatsAtContainer > 0,
        `a timer must fire during preparation; fired ${heartbeatsAtContainer} times before the container`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a supersede delivered by a timer DURING preparation creates no container', async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const controller = new AbortController();

      // Exactly how a scheduler supersedes queued work: a timer, not a
      // synchronous call before the flow starts.
      let heartbeats = 0;
      const beat = setInterval(() => { heartbeats += 1; }, 1);
      setTimeout(() => controller.abort(), 5);

      const result = await run(s, [snap], { signal: controller.signal, containerRunner: forbidden });
      clearInterval(beat);

      assert.equal(result.status, 'cancelled', `expected cancelled, got ${result.status}`);
      assert.deepEqual(result.checks, [], 'a cancelled preparation reports no check');
      assert.ok(heartbeats > 0, 'the loop must have been serviceable while preparation ran');
      // `forbidden` throws if a container is ever planned, so reaching here at
      // all proves no container was created after cancellation.
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('cancellation during preparation starts no real container and leaves none behind',
    { skip: containerSkip }, async () => {
    const s = scenario();
    try {
      const snap = submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER });
      const attemptId = `prepcancel-${process.pid}-${counter += 1}`;
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 5);

      // The REAL container runner, not a spy: the claim is that no container is
      // created, so nothing may stand in for the thing that would create one.
      const result = await runDemoCandidate({
        job: jobFor(s, [snap]), attemptId, snapshots: [snap],
        baselineRepository: s.src.repoPath, privateRoot: path.join(s.scratch, `priv-${attemptId}`),
        trustedRoot: TRUSTED_ROOT, profile: PROFILE, imageRef: IMAGE,
        trustedInventory: TRUSTED_INVENTORY, signal: controller.signal,
      });

      assert.equal(result.status, 'cancelled', `expected cancelled, got ${result.status}`);
      assert.ok(!result.checks.some((c) => c.result === 'passed'), 'a cancelled run is never a pass');
      const survivors = spawnSync('docker', ['ps', '-aq', '--filter', `name=cc-demo-${attemptId}`],
        { encoding: 'utf8' }).stdout.trim();
      assert.equal(survivors, '', `no container may exist for a cancelled preparation: ${survivors}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
// Responsiveness WITHIN a participant.
//
// The earlier regression asserted only that at least one timer fired before the
// container stage. That is satisfied by yielding once per participant, and the
// coordinator reproduced the consequence: a 400-file snapshot admitted every
// file before a 1ms abort timer could run, holding the loop for ~4.8s. These
// cases assert progress and cancellation INSIDE one participant's work.
// ---------------------------------------------------------------------------
describe('cooperative progress inside a single participant', () => {
  /** A snapshot with enough files that admission is substantial work. */
  const wideSnapshot = (s, fileCount) => {
    const changes = {};
    for (let i = 0; i < fileCount; i += 1) {
      // Unique content per file, so every one is a distinct object to write.
      changes[`src/gen/mod${i}.ts`] = `export const v${i} = ${i}; // ${'x'.repeat(64)}\n`;
    }
    return submitSnapshot(s, 'session.api', changes);
  };

  test('a timer fires MANY times during one participant, not once after it', async () => {
    const s = scenario();
    try {
      const snap = wideSnapshot(s, 400);
      let heartbeats = 0;
      const beat = setInterval(() => { heartbeats += 1; }, 1);
      let heartbeatsAtContainer = null;
      const spy = () => {
        heartbeatsAtContainer = heartbeats;
        return { started: true, exitCode: 0, stdout: '{}', stderr: '', termination: null,
                 truncated: false, containerId: 'spy', cleanupFailed: false };
      };
      const result = await run(s, [snap], { containerRunner: spy });
      clearInterval(beat);

      assert.notEqual(result.status, 'cancelled');
      assert.ok(heartbeatsAtContainer !== null, 'preparation must reach the container stage');
      // One yield per participant would give a single-digit count here. The
      // threshold is deliberately well above that and well below the count a
      // per-file yield produces, so it distinguishes the two designs.
      assert.ok(heartbeatsAtContainer >= 5,
        `a 400-file participant must yield repeatedly; saw ${heartbeatsAtContainer} heartbeats`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('cancellation armed after admission BEGINS stops before every file is admitted', async () => {
    const s = scenario();
    try {
      const fileCount = 400;
      const snap = wideSnapshot(s, fileCount);
      const controller = new AbortController();

      // Arm the abort once admission is genuinely UNDER WAY, from a real timer,
      // exactly as a scheduler superseding queued work would. A 1ms delay is
      // not enough to prove anything: it lands on a stage boundary before
      // admission starts, which the previous implementation also honoured. This
      // delay is past that boundary and far short of the ~4.8s a 400-file
      // participant took to admit in full.
      let heartbeats = 0;
      const beat = setInterval(() => { heartbeats += 1; }, 1);
      setTimeout(() => controller.abort(), 150);

      const started = process.hrtime.bigint();
      const result = await run(s, [snap], { signal: controller.signal, containerRunner: forbidden });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      clearInterval(beat);

      assert.equal(result.status, 'cancelled', `expected cancelled, got ${result.status}`);
      assert.deepEqual(result.checks, [], 'a cancelled participant reports no check');
      assert.ok(heartbeats > 0, 'the loop stayed serviceable during admission');
      // The coordinator measured ~4.8s to admit all 400 files before the abort
      // took effect. Stopping part way through must be markedly faster.
      assert.ok(elapsedMs < 2000,
        `cancellation must stop admission part way through, took ${elapsedMs.toFixed(0)}ms`);
      // `forbidden` throws if a container is ever planned, so arriving here
      // proves none was created.
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a cancelled participant leaves the source repository untouched', async () => {
    const s = scenario();
    try {
      const snap = wideSnapshot(s, 200);
      const before = participantState(s.src.repoPath);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1);
      const result = await run(s, [snap], { signal: controller.signal, containerRunner: forbidden });
      assert.equal(result.status, 'cancelled');
      assert.deepEqual(participantState(s.src.repoPath), before,
        'HEAD, refs, index bytes and working files must be unchanged by a cancelled admission');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// CC-024: the verdict is the exit code of a container that RAN and ENDED. `State.ExitCode` also
// reads 0 for one that never started or is still running, which `docker start -a` returns from
// when the daemon drops the connection. A stand-in `docker` on PATH plays those states.
describe('a container that did not run to its end is never a pass', () => {
  /** `state`: what `docker inspect` knows of the container, as status, exit code, running. */
  async function verdict(state, startExit = 0) {
    const [status, exitCode, running] = state.split(' ');
    const s = scenario();
    const bin = mkdtempSync(path.join(s.scratch, 'bin-'));
    writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$1" in
  info) echo linux/aarch64 ;;
  image) echo linux/arm64 null ;;
  create) echo ${'f'.repeat(64)} ;;
  start) exit ${startExit} ;;
  inspect) echo "$3" | sed 's/{{.State.Status}}/${status}/; s/{{.State.ExitCode}}/${exitCode}/; s/{{.State.Running}}/${running}/' ;;
esac
`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    try {
      return await run(s, [submitSnapshot(s, 'session.api', { 'src/producer.ts': COMPATIBLE_PRODUCER })]);
    } finally {
      process.env.PATH = before;
      rmSync(s.scratch, { recursive: true, force: true });
    }
  }

  test('positive control: an exited container decides by its exit code', async () => {
    assert.equal((await verdict('exited 0 false')).status, 'passed');
    assert.equal((await verdict('exited 1 false', 1)).status, 'failed');
  });

  for (const [name, state] of [
    ['never started', 'created 0 false'],
    ['still running when the attach ended', 'running 0 true'],
  ]) {
    // No result at all, so nothing is stored and the work is checked again.
    test(`a container ${name} is no result, and never a pass`, async () => {
      await assert.rejects(verdict(state, 1), /Docker did not run the check to its end/);
    });
  }
});
