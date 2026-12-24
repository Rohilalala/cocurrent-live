// CMP-01 milestone 1 proof. Local, offline, synthetic fixtures only.
// This proves baseline-relative capture and participant-state preservation.
// It does NOT prove Chokidar timing, network upload, reconnect, native hooks
// or any product end-to-end behaviour.
import assert from 'node:assert/strict';
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';

import {
  BaselineMismatchError, buildSnapshot, canonicalJson, captureOverlay, isSafeRepoPath, sha256Hex,
} from '../lib/capture.mjs';
import {
  applyWorktreeACases, applyWorktreeBCases, createFixture, destroyFixture, fixtureGit, fixtureWrite,
} from '../lib/fixture.mjs';
import { observeParticipantState } from '../lib/preserve.mjs';
import { localStateIsPrivate, resolveWorktree } from '../lib/worktree.mjs';

const PROJECT_ID = 'cmp01.fixture';
const OUT_DIR = path.join(tmpdir(), 'cocurrent-cmp01-out');

let fixture;
let cleanFixture;
let cleanOverlay;
let bindingA;
let bindingB;
let overlayA;
let overlayB;
let stateBeforeA;
let stateAfterA;
let stateBeforeB;
let stateAfterB;

const byPath = (overlay) => new Map(overlay.files.map((f) => [f.path, f]));

before(() => {
  fixture = createFixture();
  applyWorktreeACases(fixture.worktrees.a);
  applyWorktreeBCases(fixture.worktrees.b);

  bindingA = resolveWorktree(fixture.worktrees.a, PROJECT_ID);
  bindingB = resolveWorktree(fixture.worktrees.b, PROJECT_ID);

  // Deliberate fixture edits are already done. Preservation is measured across
  // the capture call only.
  stateBeforeA = observeParticipantState(bindingA);
  overlayA = captureOverlay({ root: bindingA.root, baseCommit: fixture.baseCommit });
  stateAfterA = observeParticipantState(bindingA);

  stateBeforeB = observeParticipantState(bindingB);
  overlayB = captureOverlay({ root: bindingB.root, baseCommit: fixture.baseCommit });
  stateAfterB = observeParticipantState(bindingB);

  // Wire-emission tests need source the pilot can fully represent. Worktree A
  // deliberately contains a symlink, an oversize file and a binary file, which
  // are relevant-but-unsupported source and therefore ineligible for emission by
  // design. Splitting the fixture keeps the safety rule intact instead of
  // loosening it to let the emission tests pass.
  cleanFixture = createFixture();
  applyWorktreeACases(cleanFixture.worktrees.a, { unsupported: false });
  cleanOverlay = captureOverlay({
    root: cleanFixture.worktrees.a,
    baseCommit: cleanFixture.baseCommit,
  });

  mkdirSync(OUT_DIR, { recursive: true });
});

after(() => {
  if (fixture) destroyFixture(fixture);
  if (cleanFixture) destroyFixture(cleanFixture);
});

describe('worktree identity (gate G09, milestone scope)', () => {
  test('a linked worktree .git file resolves to a private git dir', () => {
    for (const binding of [bindingA, bindingB]) {
      assert.equal(binding.isLinkedWorktree, true);
      assert.notEqual(binding.gitDir, binding.gitCommonDir);
      assert.ok(binding.gitDir.includes(path.join('.git', 'worktrees')));
    }
    assert.equal(bindingA.worktreeName, 'wt-a');
    assert.equal(bindingB.worktreeName, 'wt-b');
  });

  test('the two worktrees have distinct bindings, roots, branches and indexes', () => {
    assert.notEqual(bindingA.root, bindingB.root);
    assert.notEqual(bindingA.gitDir, bindingB.gitDir);
    assert.notEqual(bindingA.indexPath, bindingB.indexPath);
    assert.notEqual(bindingA.bindingId, bindingB.bindingId);
    assert.equal(bindingA.branch, 'session/a');
    assert.equal(bindingB.branch, 'session/b');
    assert.notEqual(bindingA.headCommit, bindingB.headCommit);
    // Same shared object store, as expected for two worktrees of one clone.
    assert.equal(bindingA.gitCommonDir, bindingB.gitCommonDir);
  });

  test('local state directories are worktree-private, never in the common git dir', () => {
    assert.notEqual(bindingA.localStateDir, bindingB.localStateDir);
    assert.equal(localStateIsPrivate(bindingA), true);
    assert.equal(localStateIsPrivate(bindingB), true);
  });
});

describe('baseline-relative overlay (gate G08, milestone scope)', () => {
  test('a change committed on the descendant branch is in the overlay', () => {
    const entry = byPath(overlayA).get('src/alpha.ts');
    assert.ok(entry, 'committed descendant change missing from overlay');
    assert.equal(entry.operation, 'upsert');
    assert.equal(entry.sha256, sha256Hex(Buffer.from('export const alpha = "committed-descendant";\n')));
  });

  test('git diff HEAD alone would have missed that change (negative control)', () => {
    const diffHead = fixtureGit(bindingA.root, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
    assert.ok(!diffHead.includes('src/alpha.ts'));
    assert.ok(byPath(overlayA).has('src/alpha.ts'));
  });

  test('a committed change later undone in the saved file is absent', () => {
    // src/beta.ts differs from HEAD but equals B on disk, so the saved overlay
    // relative to B must contain nothing for it.
    const diffHead = fixtureGit(bindingA.root, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
    assert.ok(diffHead.includes('src/beta.ts'), 'fixture precondition: beta differs from HEAD');
    assert.equal(byPath(overlayA).has('src/beta.ts'), false);
  });

  test('unstaged and staged modifications are both present with saved bytes', () => {
    const gamma = byPath(overlayA).get('src/gamma.ts');
    const delta = byPath(overlayA).get('src/delta.ts');
    assert.equal(gamma.sha256, sha256Hex(Buffer.from('export const gamma = "unstaged";\n')));
    assert.equal(delta.sha256, sha256Hex(Buffer.from('export const delta = "staged";\n')));
  });

  test('a new untracked text file is present', () => {
    const entry = byPath(overlayA).get('src/new-file.ts');
    assert.equal(entry.operation, 'upsert');
    assert.equal(entry.size, Buffer.byteLength('export const created = true;\n'));
  });

  test('committed and working-tree deletions both use explicit delete semantics', () => {
    for (const p of ['src/removed.ts', 'docs/note.md']) {
      const entry = byPath(overlayA).get(p);
      assert.ok(entry, `${p} missing`);
      assert.equal(entry.operation, 'delete');
      assert.equal(entry.sha256, null);
      assert.equal(entry.size, 0);
      assert.equal(entry.mode, '100644');
    }
  });

  test('a mode-only change is reported with identical bytes', () => {
    const entry = byPath(overlayA).get('scripts/run.sh');
    assert.ok(entry, 'mode-only change missing from overlay');
    assert.equal(entry.operation, 'upsert');
    assert.equal(entry.mode, '100755');
    assert.equal(entry.sha256, sha256Hex(Buffer.from('#!/bin/sh\necho base\n')));
  });

  test('unchanged baseline files produce no entries', () => {
    assert.equal(byPath(overlayA).has('.gitignore'), false);
  });

  test('policy-refused inputs are reported explicitly, never silently omitted', () => {
    const reasons = new Map(overlayA.unsupported.map((u) => [u.path, u.reason]));
    assert.equal(reasons.get('src/link.ts'), 'symlink');
    assert.equal(reasons.get('src/big.txt'), 'file_too_large');
    assert.equal(reasons.get('src/blob.bin'), 'binary');
    for (const p of ['src/link.ts', 'src/big.txt', 'src/blob.bin']) {
      assert.equal(byPath(overlayA).has(p), false);
    }
  });

  test('unsupported relevant source is complete but NOT eligible', () => {
    // Worktree A contains a leaf symlink, an oversize file and a binary file.
    // Their state is known, so the capture is complete; but the v0.2.0 Snapshot
    // has no field to say they were omitted, so it cannot carry this capture's
    // meaning and must not be emitted.
    assert.ok(overlayA.unsupported.length > 0);
    assert.deepEqual(overlayA.refusals, []);
    assert.equal(overlayA.complete, true, 'state was determined for every candidate');
    assert.equal(overlayA.eligible, false, 'omitted source cannot be represented on the wire');
  });

  test('policy-excluded artifacts alone leave a capture eligible', () => {
    // The clean variant still excludes .env.local and dist/, and stays usable:
    // an excluded build artefact must not condemn an otherwise useful capture.
    assert.ok(cleanOverlay.excluded.length > 0);
    assert.deepEqual(cleanOverlay.unsupported, []);
    assert.deepEqual(cleanOverlay.refusals, []);
    assert.equal(cleanOverlay.eligible, true);
  });

  test('gitignored paths never become capture candidates', () => {
    for (const entry of overlayA.files) {
      assert.ok(!entry.path.startsWith('node_modules/'));
      assert.notEqual(entry.path, '.env');
    }
  });

  test('baseline-TRACKED excluded paths are refused by the hard filter', () => {
    // .gitignore cannot protect a path that is already tracked in B, so the
    // capture filter must refuse it. Both a modification and a deletion.
    const excluded = new Set(overlayA.excluded.map((l) => l.path));
    assert.ok(excluded.has('.env.local'), '.env.local must be reported as excluded');
    assert.ok(excluded.has('dist/generated.js'), 'dist/ must be reported as excluded');
    assert.equal(byPath(overlayA).has('.env.local'), false);
    assert.equal(byPath(overlayA).has('dist/generated.js'), false);
  });

  test('.env.example is not treated as an excluded env file', () => {
    const entry = byPath(overlayA).get('.env.example');
    assert.ok(entry, '.env.example must be captured');
    assert.equal(entry.operation, 'upsert');
  });

  test('manifest paths are safe, sorted and unique', () => {
    const paths = overlayA.files.map((f) => f.path);
    assert.deepEqual(paths, paths.toSorted());
    assert.equal(new Set(paths).size, paths.length);
    for (const p of paths) assert.equal(isSafeRepoPath(p), true);
  });

  test('the overlay is exactly the expected case set', () => {
    assert.deepEqual(overlayA.files.map((f) => `${f.operation} ${f.path} ${f.mode}`).toSorted(), [
      'delete docs/note.md 100644',
      'delete src/removed.ts 100644',
      'upsert .env.example 100644',
      'upsert scripts/run.sh 100755',
      'upsert src/alpha.ts 100644',
      'upsert src/delta.ts 100644',
      'upsert src/gamma.ts 100644',
      'upsert src/new-file.ts 100644',
    ]);
  });

  test('a worktree that does not descend from B is refused', () => {
    const orphan = path.join(fixture.scratch, 'orphan');
    mkdirSync(orphan, { recursive: true });
    fixtureGit(orphan, ['init', '-q', '-b', 'main']);
    fixtureWrite(orphan, 'a.txt', 'a\n');
    fixtureGit(orphan, ['add', '-A']);
    fixtureGit(orphan, ['commit', '-q', '-m', 'unrelated']);
    // Make B's objects reachable so the failure is ancestry, not a missing object.
    fixtureGit(orphan, ['fetch', '-q', fixture.primary, 'main']);
    assert.throws(
      () => captureOverlay({ root: orphan, baseCommit: fixture.baseCommit }),
      (error) => error instanceof BaselineMismatchError && error.code === 'baseline_mismatch',
    );
  });
});

describe('two worktrees produce isolated overlays (gate G09, milestone scope)', () => {
  test('worktree B sees only its own saved changes', () => {
    assert.deepEqual(overlayB.files.map((f) => f.path), ['src/gamma.ts', 'src/only-in-b.ts']);
    assert.equal(byPath(overlayB).get('src/gamma.ts').sha256,
      sha256Hex(Buffer.from('export const gamma = "worktree-b";\n')));
  });

  test("neither overlay contains the other worktree's files", () => {
    assert.equal(byPath(overlayA).has('src/only-in-b.ts'), false);
    assert.equal(byPath(overlayB).has('src/new-file.ts'), false);
  });

  test('the same path changed in both worktrees yields different bytes', () => {
    assert.notEqual(byPath(overlayA).get('src/gamma.ts').sha256, byPath(overlayB).get('src/gamma.ts').sha256);
  });
});

describe('participant state preservation (gate G08/G09, milestone scope)', () => {
  test('capture leaves HEAD, refs, index bytes and working files byte-identical', () => {
    for (const [before_, after_] of [[stateBeforeA, stateAfterA], [stateBeforeB, stateAfterB]]) {
      assert.equal(after_.head, before_.head);
      assert.equal(after_.refs, before_.refs);
      assert.equal(after_.indexDigest, before_.indexDigest);
      assert.ok(before_.indexDigest, 'index digest must be observable');
      assert.deepEqual(after_.files, before_.files);
    }
  });

  test('capturing worktree A does not disturb worktree B', () => {
    const bStateNow = observeParticipantState(bindingB);
    assert.equal(bStateNow.head, stateBeforeB.head);
    assert.deepEqual(bStateNow.files, stateAfterB.files);
  });
});

describe('manifest identity and canonical hashing', () => {
  const ids = { projectId: PROJECT_ID, sessionId: 'session.a', epochId: 'epoch.1', sequence: 1, specRevision: 1, intentRevision: 1 };

  test('canonical JSON sorts keys recursively and rejects non-integer numbers', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, 1], c: 'x' } }), '{"a":{"c":"x","d":[3,1]},"b":1}');
    assert.throws(() => canonicalJson({ a: 1.5 }), TypeError);
  });

  test('manifestHash is stable, excludes itself, and changes with content', () => {
    const snapshot = buildSnapshot({ ...ids, overlay: cleanOverlay });
    const again = buildSnapshot({ ...ids, overlay: cleanOverlay });
    assert.equal(snapshot.manifestHash, again.manifestHash);
    assert.match(snapshot.manifestHash, /^[a-f0-9]{64}$/);

    const { manifestHash, ...body } = snapshot;
    assert.equal(manifestHash, sha256Hex(Buffer.from(canonicalJson(body), 'utf8')));

    const mutated = buildSnapshot({
      ...ids,
      overlay: {
        ...cleanOverlay,
        files: [
          ...cleanOverlay.files.slice(1),
          { ...cleanOverlay.files[0], size: cleanOverlay.files[0].size + 1 },
        ],
      },
    });
    assert.notEqual(mutated.manifestHash, snapshot.manifestHash);
  });

  test('the two worktrees produce different manifest hashes', () => {
    const a = buildSnapshot({ ...ids, sessionId: 'session.a', overlay: cleanOverlay });
    const b = buildSnapshot({ ...ids, sessionId: 'session.b', overlay: overlayB });
    assert.notEqual(a.manifestHash, b.manifestHash);
  });

  test('emits both snapshots for external schema validation', () => {
    for (const [sessionId, overlay] of [['session.a', cleanOverlay], ['session.b', overlayB]]) {
      const snapshot = buildSnapshot({ ...ids, sessionId, overlay });
      writeFileSync(path.join(OUT_DIR, `${sessionId}.snapshot.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
    }
    console.log(`emitted snapshots to ${OUT_DIR}`);
  });
});

// Baseline digests are kept between captures (by object id). Nothing about a working file is.
test('a later capture still sees an edit of the same size and time, and follows a new baseline', () => {
  const own = createFixture();
  try {
    const root = own.worktrees.a;
    const file = path.join(root, 'src/alpha.ts');
    const changed = (baseCommit) => byPath(captureOverlay({ root, baseCommit })).has('src/alpha.ts');
    assert.equal(changed(own.baseCommit), false);

    const before = statSync(file);
    const edited = 'x'.repeat(before.size);
    writeFileSync(file, edited);
    utimesSync(file, before.atime, before.mtime);
    assert.equal(changed(own.baseCommit), true);

    fixtureGit(root, ['commit', '-q', '-a', '-m', 'edit']);
    const next = fixtureGit(root, ['rev-parse', 'HEAD']).trim();
    assert.equal(changed(next), false);
    assert.equal(changed(own.baseCommit), true);
  } finally {
    destroyFixture(own);
  }
});
