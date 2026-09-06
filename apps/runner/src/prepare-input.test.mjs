// The connected preparation flow, with execution visibly unavailable.
//
// Real synthetic private stores and real assembly output. Nothing here executes
// a candidate, a participant script or the acceptance harness; the only driver
// exercised is a clearly labelled FAKE, and its exit code is never treated as
// check evidence. The real supervisor is exercised separately, in its own
// suites, against repository-authored synthetic control programs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, comparePathsByCodePoint, createPrivateStore, importBaseline, writeSnapshotCommit,
} from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { prepareInput, PrepareError, recheckAtExecutionBoundary } from './prepare-input.ts';
import {
  executePrepared, UNRESOLVED_CONTAINER_REQUIREMENTS, unavailableContainerDriver,
} from './execution-driver.ts';

const IDS = { projectId: 'run02.prepare', epochId: 'epoch.prepare' };
const LIMITS = { maxFiles: 100, maxFileBytes: 1 << 20, maxTotalBytes: 8 << 20 };
const TRUSTED = { 'harness/run-check.mjs': 'entry\n', 'account/contract.ts': 'contract\n' };
let counter = 0;

function scenario() {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'prepare-')));
  const src = createParticipantRepo(path.join(scratch, 'participant'), {
    'src/plain.ts': 'export const plain = 1;\n',
    'docs/note.md': '# note\n',
  });
  const store = createPrivateStore(path.join(scratch, 'private.git'));
  importBaseline(store, src.repoPath, 'refs/heads/main', src.baseCommit, IDS);
  const parent = path.join(scratch, 'prepared');
  mkdirSync(parent);

  // A separate trusted tree, with the relative layout preserved.
  const trustedRoot = path.join(scratch, 'trusted');
  const trustedInventory = [];
  for (const [rel, content] of Object.entries(TRUSTED)) {
    const target = path.join(trustedRoot, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    trustedInventory.push({ path: rel, sha256: createHash('sha256').update(content).digest('hex') });
  }
  return { scratch, src, store, parent, trustedRoot, trustedInventory, baseCommit: src.baseCommit };
}

function assembleCandidate(s) {
  const edited = Buffer.from('export const plain = 2;\n');
  const snapshot = {
    protocolVersion: '0.2.0', ...IDS, sessionId: 'session.a', baseCommit: s.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [{ path: 'src/plain.ts', operation: 'upsert', sha256: sha256Hex(edited), size: edited.byteLength, mode: '100644' }]
      .toSorted((a, b) => comparePathsByCodePoint(a.path, b.path)),
  };
  snapshot.manifestHash = manifestHash(snapshot);
  const commit = writeSnapshotCommit(s.store, snapshot, new Map([[sha256Hex(edited), edited]]),
    path.join(s.scratch, `idx-${counter += 1}`));
  const result = assemble(s.store, [commit]);
  assert.equal(result.status, 'assembled');
  return result;
}

const request = (s, tree, over = {}) => ({
  selection: { candidateTree: tree, store: s.store, label: 'synthetic-selection' },
  destinationParent: s.parent,
  destinationName: `prep-${counter += 1}`,
  limits: LIMITS,
  trustedRoot: s.trustedRoot,
  trustedInventory: s.trustedInventory,
  ...over,
});

// ---------------------------------------------------------------------------
describe('a successful preparation', () => {
  test('joins assembly, materialization and trusted verification, preserving identity', () => {
    const s = scenario();
    try {
      const assembled = assembleCandidate(s);
      const prepared = prepareInput(request(s, assembled.tree));

      // Selected source identity survives end to end.
      assert.equal(prepared.selection.candidateTree, assembled.tree);
      assert.equal(prepared.selection.store, s.store);
      assert.equal(prepared.selection.label, 'synthetic-selection');

      // Candidate bytes are on disk.
      assert.ok(existsSync(prepared.candidateDirectory));
      assert.deepEqual(prepared.candidateFiles.map((f) => f.path).toSorted(), ['docs/note.md', 'src/plain.ts']);

      // Per-file trusted digests are carried verbatim; there is no rollup.
      assert.deepEqual([...prepared.trustedFiles], s.trustedInventory);
      assert.equal(Object.hasOwn(prepared, 'fixtureDigest'), false,
        'no aggregate digest may be invented here');

      // The record is immutable.
      assert.equal(Object.isFrozen(prepared), true);
      assert.throws(() => { prepared.candidateDirectory = '/tmp/elsewhere'; }, TypeError);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('there is no caller-supplied verified shortcut', () => {
    const s = scenario();
    try {
      const assembled = assembleCandidate(s);
      // Tamper with the trusted tree, then claim it is fine. The claim is
      // ignored: verification is performed here, never asserted by a caller.
      writeFileSync(path.join(s.trustedRoot, 'account/contract.ts'), 'tampered\n');
      assert.throws(
        () => prepareInput({ ...request(s, assembled.tree), verified: true, trustedVerified: true }),
        (e) => e instanceof PrepareError && e.code === 'trusted_inventory_unverified',
      );
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('a refusal stops the flow', () => {
  test('a materialization refusal stops before any trusted verification', () => {
    const s = scenario();
    try {
      assert.throws(() => prepareInput(request(s, 'a'.repeat(40))),
        (e) => e instanceof PrepareError && e.stage === 'materialize' && e.code === 'object_missing');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an unverified trusted inventory stops the flow and yields no prepared input', () => {
    const s = scenario();
    try {
      const assembled = assembleCandidate(s);
      rmSync(path.join(s.trustedRoot, 'harness/run-check.mjs'));
      let thrown = null;
      try { prepareInput(request(s, assembled.tree)); } catch (e) { thrown = e; }
      assert.ok(thrown instanceof PrepareError);
      assert.equal(thrown.stage, 'trusted_inventory');
      assert.equal(thrown.code, 'trusted_inventory_unverified');
      assert.equal(thrown.observations[0].problem, 'missing');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a partial-directory failure is surfaced with its location', () => {
    const s = scenario();
    try {
      const assembled = assembleCandidate(s);
      const name = `prep-${counter += 1}`;
      // Occupy the destination so materialization refuses cleanly first.
      mkdirSync(path.join(s.parent, name));
      assert.throws(() => prepareInput(request(s, assembled.tree, { destinationName: name })),
        (e) => e.stage === 'materialize' && e.code === 'destination_exists');
      assert.deepEqual(readdirSync(path.join(s.parent, name)), [], 'the occupied directory is untouched');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a failed preparation invokes no driver at all', () => {
    const s = scenario();
    try {
      let invoked = 0;
      const spy = {
        name: 'fake:spy',
        probe: () => { invoked += 1; return { availability: 'available', missing: [] }; },
        run: () => { invoked += 1; return { started: true, exitCode: 0, signal: null }; },
      };
      rmSync(path.join(s.trustedRoot, 'harness/run-check.mjs'));
      const assembled = assembleCandidate(s);
      assert.throws(() => {
        const prepared = prepareInput(request(s, assembled.tree));
        executePrepared(prepared, spy);
      }, (e) => e instanceof PrepareError);
      assert.equal(invoked, 0, 'no driver may be probed or run from a failed preparation');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('execution is visibly unavailable by default', () => {
  test('the default driver reports setup_required and names every unresolved input', () => {
    const s = scenario();
    try {
      const prepared = prepareInput(request(s, assembleCandidate(s).tree));
      const outcome = executePrepared(prepared);

      assert.equal(outcome.availability, 'setup_required');
      assert.equal(outcome.driver, null, 'nothing ran, so there are no driver facts');
      assert.equal(outcome.selection.candidateTree, prepared.selection.candidateTree);
      const keys = outcome.missing.map((m) => m.key);
      for (const required of ['image.platformManifestDigest', 'profile.argvAndTimeout', 'mounts.roles',
        'runtime.isolation', 'runtime.limits', 'lifecycle.cancellation', 'fixture.rollupSemantics']) {
        assert.ok(keys.includes(required), `${required} must be named as unresolved`);
      }
      assert.equal(outcome.missing.length, UNRESOLVED_CONTAINER_REQUIREMENTS.length);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the default driver refuses to be invoked even if probe is bypassed', () => {
    assert.throws(() => unavailableContainerDriver.run(),
      /must never be invoked/);
  });

  test('a clearly labelled FAKE driver exercises orchestration only', () => {
    const s = scenario();
    try {
      const prepared = prepareInput(request(s, assembleCandidate(s).tree));
      let sawDirectory = null;
      const fake = {
        name: 'fake:orchestration-only',
        probe: () => ({ availability: 'available', missing: [] }),
        run: (input) => {
          // The fake only records what it was handed. It executes nothing.
          sawDirectory = input.candidateDirectory;
          return { started: true, exitCode: 0, signal: null };
        },
      };
      const outcome = executePrepared(prepared, fake);

      assert.equal(outcome.availability, 'available');
      assert.equal(sawDirectory, prepared.candidateDirectory, 'the driver receives the prepared input');
      assert.equal(outcome.driver.name, 'fake:orchestration-only');
      assert.equal(outcome.driver.exitCode, 0);
      // The crucial negative: a fake exit 0 is a DRIVER FACT and carries no
      // check verdict, no coverage and no passed/failed mapping.
      assert.equal(Object.hasOwn(outcome, 'passed'), false);
      assert.equal(Object.hasOwn(outcome, 'result'), false);
      assert.equal(Object.hasOwn(outcome, 'coverage'), false);
      assert.equal(Object.hasOwn(outcome.driver, 'passed'), false);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('the execution-boundary recheck, and what it does not prove', () => {
  test('a trusted tree changed after preparation stops execution', () => {
    const s = scenario();
    try {
      const prepared = prepareInput(request(s, assembleCandidate(s).tree));
      // Prepared cleanly; now another writer changes the backing tree.
      writeFileSync(path.join(s.trustedRoot, 'account/contract.ts'), 'changed after preparation\n');

      assert.throws(() => recheckAtExecutionBoundary(prepared),
        (e) => e instanceof PrepareError && e.code === 'trusted_inventory_changed');
      let ran = 0;
      assert.throws(() => executePrepared(prepared, {
        name: 'fake:should-not-run',
        probe: () => { ran += 1; return { availability: 'available', missing: [] }; },
        run: () => { ran += 1; return { started: true, exitCode: 0, signal: null }; },
      }), (e) => e.code === 'trusted_inventory_changed');
      assert.equal(ran, 0, 'a changed trusted tree must stop before any driver');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('two scans bracket a window; they do not close it', () => {
    const s = scenario();
    try {
      const prepared = prepareInput(request(s, assembleCandidate(s).tree));
      const target = path.join(s.trustedRoot, 'account/contract.ts');
      const original = 'contract\n';

      // Change and restore BETWEEN the two scans. Both scans verify, yet the
      // tree demonstrably differed in between. This is recorded as a limitation
      // rather than papered over: neither a recheck nor a read-only mount stops
      // another host writer from touching the backing tree.
      recheckAtExecutionBoundary(prepared);
      writeFileSync(target, 'transiently different\n');
      writeFileSync(target, original);
      assert.doesNotThrow(() => recheckAtExecutionBoundary(prepared),
        'both scans pass even though the tree changed in between');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
