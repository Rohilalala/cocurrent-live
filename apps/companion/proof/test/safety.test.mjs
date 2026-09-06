// CMP-01 FIX-01 regressions for coordinator findings R1, R2 and R3.
// Synthetic fixtures only, offline. Every "outside the worktree" location is a
// sibling directory of the fixture's own temp scratch, containing only bytes
// this file wrote. No real source, credential or user path is involved.
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

// Deliberately no named import of the new error classes: these regressions must
// also link against the reviewed SHA, where those exports do not exist, so that
// they fail on assertions rather than on module resolution. Assert on the stable
// `code` instead of the class identity.
import {
  buildSnapshot, captureOverlay, DEFAULT_LIMITS, OverlayCapError, sha256Hex,
} from '../lib/capture.mjs';
import { applyWorktreeBCases, createFixture, destroyFixture } from '../lib/fixture.mjs';
import { failingOn, recordingOpens, withPatchedFs } from '../lib/faults.mjs';
import { observeParticipantState } from '../lib/preserve.mjs';
import { resolveWorktree } from '../lib/worktree.mjs';

const IDS = {
  projectId: 'cmp01.fixture',
  sessionId: 'session.a',
  epochId: 'epoch.1',
  sequence: 1,
  specRevision: 1,
  intentRevision: 1,
};

/** Run `fn` against a fresh fixture and always tear it down. */
function withFixture(fn) {
  const fixture = createFixture();
  try {
    return fn(fixture);
  } finally {
    destroyFixture(fixture);
  }
}

const BASELINE_SRC_CHILDREN = [
  'src/alpha.ts', 'src/beta.ts', 'src/delta.ts', 'src/gamma.ts', 'src/removed.ts', 'src/zeta-large.ts',
];

/**
 * Replace the worktree's tracked `src/` directory with a symlink.
 * @returns {{root: string, target: string}}
 */
function replaceSrcWithSymlink(fixture, kind) {
  const root = fixture.worktrees.a;
  let target;
  if (kind === 'outside') {
    target = path.join(fixture.scratch, 'synthetic-outside-worktree');
    mkdirSync(target);
    // Synthetic decoy bytes. If capture ever reads through the symlink, this
    // digest shows up in the manifest and the assertion below catches it.
    writeFileSync(path.join(target, 'alpha.ts'), 'synthetic-outside-source\n');
  } else if (kind === 'inside') {
    target = path.join(root, 'docs');
  } else {
    target = path.join(fixture.scratch, 'synthetic-missing-target');
  }
  renameSync(path.join(root, 'src'), path.join(fixture.scratch, 'preserved-src'));
  symlinkSync(target, path.join(root, 'src'));
  return { root, target };
}

describe('R1: a symlinked ancestor is refused, not followed', () => {
  for (const kind of ['outside', 'inside', 'dangling']) {
    test(`a ${kind} parent symlink yields no descendant source and no false deletions`, () => {
      withFixture((fixture) => {
        const { root, target } = replaceSrcWithSymlink(fixture, kind);

        const opened = [];
        const overlay = withPatchedFs(recordingOpens(opened),
          () => captureOverlay({ root, baseCommit: fixture.baseCommit }));

        // Output omission.
        assert.deepEqual(overlay.files.filter((f) => f.path.startsWith('src/')), [],
          'no descendant of a refused ancestor may be emitted, as upsert or delete');

        // Read avoidance: prove no file under the symlinked ancestor, and none
        // under its target, was ever opened. This is stronger than checking the
        // manifest, which would also pass if we read the bytes and then dropped
        // the entry.
        // Nothing may be opened *through* the refused ancestor. For the
        // outside variant the target is also off-limits; for the inside variant
        // the target is `docs/`, which capture may still read under its own
        // real path, so only the `src/` route is forbidden there.
        const forbiddenPrefixes = [`${path.join(root, 'src')}${path.sep}`];
        if (kind === 'outside') forbiddenPrefixes.push(`${target}${path.sep}`);
        const forbidden = opened.filter((p) => forbiddenPrefixes.some((prefix) => p.startsWith(prefix)));
        assert.deepEqual(forbidden, [], 'capture must not open anything beneath a refused ancestor');

        // Explicit refusal, with every affected baseline child named.
        const refused = new Map(overlay.refusals.map((r) => [r.path, r.reason]));
        for (const child of BASELINE_SRC_CHILDREN) {
          assert.equal(refused.get(child), 'ancestor_symlink', `${child} must be refused`);
        }
        assert.equal(overlay.complete, false);
        assert.equal(overlay.eligible, false);
      });
    });
  }

  test('the outside decoy bytes never reach the manifest', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const decoy = sha256Hex(Buffer.from('synthetic-outside-source\n'));
      assert.ok(!overlay.files.some((f) => f.sha256 === decoy));
    });
  });

  test('an ineligible overlay cannot be turned into a wire snapshot', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.throws(
        () => buildSnapshot({ ...IDS, overlay }),
        (error) => error.code === 'overlay_ineligible' && error.name === 'IneligibleOverlayError',
      );
    });
  });

  test('a leaf symlink is a known omission, not an undetermined state', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      symlinkSync('alpha.ts', path.join(root, 'src/leaf-link.ts'));
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.equal(overlay.unsupported.find((l) => l.path === 'src/leaf-link.ts')?.reason, 'symlink');
      // Its state IS determined, so the capture is complete...
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.complete, true);
      // ...but it is relevant source the wire object cannot represent, so it is
      // not eligible. complete and eligible are not synonyms (R4).
      assert.equal(overlay.eligible, false);
    });
  });

  test('refusing an ancestor leaves participant Git and source state untouched', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const binding = resolveWorktree(root, IDS.projectId);
      const before = observeParticipantState(binding);
      captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.deepEqual(observeParticipantState(binding), before);
    });
  });
});

describe('R2: a filesystem error is never published as a deletion', () => {
  for (const [code, reason] of [['EIO', 'io_error'], ['EACCES', 'permission_denied']]) {
    test(`${code} on a leaf stat refuses instead of fabricating a delete`, () => {
      withFixture((fixture) => {
        const root = fixture.worktrees.a;
        const overlay = withPatchedFs(
          failingOn('lstatSync', [path.join(root, 'src/alpha.ts')], code),
          () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
        );
        assert.equal(overlay.files.find((f) => f.path === 'src/alpha.ts'), undefined);
        assert.equal(overlay.refusals.find((r) => r.path === 'src/alpha.ts')?.reason, reason);
        assert.equal(overlay.complete, false);
        assert.equal(overlay.eligible, false);
        assert.throws(() => buildSnapshot({ ...IDS, overlay }), (error) => error.code === 'overlay_ineligible');
      });
    });
  }

  test('an error on an ancestor stat refuses every descendant without deletions', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const overlay = withPatchedFs(
        failingOn('lstatSync', [path.join(root, 'src')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.deepEqual(overlay.files.filter((f) => f.path.startsWith('src/')), []);
      const refused = new Map(overlay.refusals.map((r) => [r.path, r.reason]));
      for (const child of BASELINE_SRC_CHILDREN) {
        assert.equal(refused.get(child), 'io_error');
      }
      assert.equal(overlay.eligible, false);
    });
  });

  test('an error at the read boundary refuses instead of deleting', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const overlay = withPatchedFs(
        failingOn('openSync', [path.join(root, 'src/alpha.ts')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.equal(overlay.files.find((f) => f.path === 'src/alpha.ts'), undefined);
      assert.equal(overlay.refusals.find((r) => r.path === 'src/alpha.ts')?.reason, 'io_error');
      assert.equal(overlay.eligible, false);
    });
  });

  test('a genuine ENOENT is still a real deletion', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      rmSync(path.join(root, 'src/alpha.ts'));
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const entry = overlay.files.find((f) => f.path === 'src/alpha.ts');
      assert.equal(entry.operation, 'delete');
      assert.equal(entry.sha256, null);
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.eligible, true);
    });
  });

  test('a missing ancestor directory is a real deletion of its whole subtree', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      rmSync(path.join(root, 'src'), { recursive: true });
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const deletions = overlay.files.filter((f) => f.path.startsWith('src/'));
      assert.deepEqual(deletions.map((f) => f.path), BASELINE_SRC_CHILDREN);
      assert.ok(deletions.every((f) => f.operation === 'delete' && f.sha256 === null));
      assert.deepEqual(overlay.refusals, []);
    });
  });

  test('participant state survives a capture that hit an injected fault', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      const before = observeParticipantState(binding);
      withPatchedFs(
        failingOn('lstatSync', [path.join(root, 'src/alpha.ts')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.deepEqual(observeParticipantState(binding), before);
    });
  });
});

describe('R3: the overlay budget counts included changed bytes only', () => {
  test('a pristine worktree fits a 16-byte budget because nothing changed', () => {
    withFixture((fixture) => {
      const overlay = captureOverlay({
        root: fixture.worktrees.a,
        baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxOverlayBytes: 16 },
      });
      assert.deepEqual(overlay.files, []);
      assert.equal(overlay.overlayBytes, 0);
      assert.equal(overlay.eligible, true);
    });
  });

  test('an exact-cap overlay passes, and a later large unchanged file does not trip it', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const full = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const changedBytes = full.files.reduce((sum, f) => sum + f.size, 0);
      assert.ok(changedBytes > 0);

      // src/zeta-large.ts is ~4KB, unchanged, and sorts after every changed
      // path, so it is visited while the budget is already exhausted.
      const unchangedAfter = 'src/zeta-large.ts';
      assert.ok(full.files.every((f) => f.path < unchangedAfter));

      const exact = captureOverlay({
        root, baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxOverlayBytes: changedBytes },
      });
      assert.deepEqual(exact.files, full.files);
      assert.equal(exact.overlayBytes, changedBytes);
    });
  });

  test('changed bytes over the cap are refused', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const full = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const changedBytes = full.files.reduce((sum, f) => sum + f.size, 0);
      assert.throws(
        () => captureOverlay({
          root, baseCommit: fixture.baseCommit,
          limits: { ...DEFAULT_LIMITS, maxOverlayBytes: changedBytes - 1 },
        }),
        (error) => error instanceof OverlayCapError && error.code === 'overlay_cap_exceeded',
      );
    });
  });

  test('the per-file bound is independent of the overlay budget', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'src/oversize.ts'), 'y'.repeat(2 * 1024 * 1024));
      const overlay = captureOverlay({
        root, baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxFileBytes: 1024, maxOverlayBytes: DEFAULT_LIMITS.maxOverlayBytes },
      });
      assert.equal(overlay.limitations.find((l) => l.path === 'src/oversize.ts')?.reason, 'file_too_large');
      assert.ok(!overlay.files.some((f) => f.path === 'src/oversize.ts'));
      // A refused oversize file contributes nothing to the budget either.
      assert.equal(overlay.overlayBytes, overlay.files.reduce((s, f) => s + f.size, 0));
    });
  });

  test('the reported total equals the sum of included upserts', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const sum = overlay.files
        .filter((f) => f.operation === 'upsert')
        .reduce((total, f) => total + f.size, 0);
      assert.equal(overlay.overlayBytes, sum);
      assert.ok(overlay.overlayBytes <= DEFAULT_LIMITS.maxOverlayBytes);
    });
  });
});
