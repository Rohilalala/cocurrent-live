// CMP-01 milestone 2: manual repeat-capture and recovery proof.
// Local, offline, synthetic fixtures only. Zero dependencies.
//
// WHAT THIS PROVES: that an EXPLICIT full scan, run again after the fact,
// recovers the complete saved state relative to baseline B, whatever happened
// in between - an atomic replacement, a stretch with no observation at all, a
// commit on the descendant branch, or a detour through source the pilot cannot
// represent. Every capture interval is also checked for participant-state
// preservation.
//
// WHAT THIS DOES NOT PROVE, and must never be cited as: Chokidar or any watcher
// timing, a 30-second reconciliation window, a real network reconnect, a
// durable cursor, transport, admission, SQLite, IPC, native client behaviour or
// any product end-to-end gate. There is no watcher here at all; the "missed
// observations" case works by simply not calling capture, which is a strictly
// stronger gap than a dropped event, and the recovery evidence is about the
// full scan alone.
//
// KNOWN LIMITATION, restated rather than quietly dropped: lib/capture.mjs
// narrows but does not eliminate the ancestor-directory replacement race, since
// Node exposes no portable openat/O_RESOLVE_BENEATH. Nothing below is a
// race-safe confinement claim.
import assert from 'node:assert/strict';
import { chmodSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

import { buildSnapshot, captureOverlay, sha256Hex } from '../lib/capture.mjs';
import {
  BASELINE_FILES, BASELINE_GITLINK_PATH, BASELINE_SYMLINK_PATH,
  createFixture, destroyFixture, fixtureGit,
} from '../lib/fixture.mjs';
import { observeParticipantState } from '../lib/preserve.mjs';
import { resolveWorktree } from '../lib/worktree.mjs';

const IDS = {
  projectId: 'cmp01.recapture',
  sessionId: 'session.a',
  epochId: 'epoch.1',
  sequence: 1,
  specRevision: 1,
  intentRevision: 1,
};

function withFixture(fn, options) {
  const fixture = createFixture(options);
  try {
    return fn(fixture);
  } finally {
    destroyFixture(fixture);
  }
}

const entryFor = (overlay, p) => overlay.files.find((f) => f.path === p);

/**
 * A deliberately naive reconciler that trusts an event list and only reports the
 * paths it was told about. This is the control the full scan has to beat; it is
 * NOT part of the capture path.
 */
const reconcileFromEvents = (overlay, events) =>
  overlay.files.filter((f) => events.includes(f.path));

/**
 * Assert a sibling worktree is unaffected.
 *
 * `observeParticipantState().refs` is `git show-ref`, which reads the SHARED
 * common ref store, so it legitimately reports the other worktree's branch tip
 * moving when that worktree deliberately commits. That is expected for two
 * worktrees of one clone, not a violation. What must not move is the sibling's
 * own worktree-private state: its HEAD (which is its own branch tip), its
 * private index bytes and its saved files.
 */
function assertSiblingUnaffected(binding, before) {
  const now = observeParticipantState(binding);
  assert.equal(now.head, before.head, "the sibling's own HEAD must not move");
  assert.equal(now.indexDigest, before.indexDigest, "the sibling's private index must not be rewritten");
  assert.deepEqual(now.files, before.files, "the sibling's saved files must be untouched");
}

/**
 * An explicitly driven capture session over one worktree.
 *
 * `take()` observes participant state immediately before and immediately after
 * every capture, so preservation is asserted across EVERY capture interval in
 * these sequences, including intervals whose capture refused paths or whose
 * emission was rejected. Deliberate fixture edits happen between takes, never
 * inside an interval.
 */
function openSession(root, baseCommit) {
  const binding = resolveWorktree(root, IDS.projectId);
  return {
    binding,
    take() {
      const before = observeParticipantState(binding);
      const overlay = captureOverlay({ root, baseCommit });
      const after = observeParticipantState(binding);
      assert.deepEqual(after, before,
        'a capture interval must leave HEAD, refs, private index bytes and saved files identical');
      let snapshot = null;
      let emitError = null;
      try {
        snapshot = buildSnapshot({ ...IDS, overlay });
      } catch (error) {
        emitError = error;
      }
      return { overlay, snapshot, emitError };
    },
  };
}

describe('atomic replacement is captured as the final saved state', () => {
  test('a temp-file-then-rename lands in the next explicit full capture', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);

      // Interval 1: the worktree is exactly B.
      const before = session.take();
      assert.equal(entryFor(before.overlay, 'src/alpha.ts'), undefined,
        'precondition: alpha.ts equals B, so it carries no overlay entry');
      assert.equal(before.overlay.eligible, true);

      // Deliberate fixture edit, between intervals: write a temp file and
      // rename it over the source, the way an editor saves atomically. The
      // executable bit is set on the temp file so the rename carries a mode
      // change as well as new bytes.
      const finalBytes = 'export const alpha = "atomically-replaced";\n';
      const temp = path.join(root, 'src/.alpha.ts.tmp');
      writeFileSync(temp, finalBytes);
      chmodSync(temp, 0o755);
      renameSync(temp, path.join(root, 'src/alpha.ts'));

      // Interval 2: explicit full capture again.
      const after = session.take();
      const entry = entryFor(after.overlay, 'src/alpha.ts');
      assert.ok(entry, 'the replaced file must appear in the B-relative overlay');
      assert.equal(entry.operation, 'upsert');
      assert.equal(entry.sha256, sha256Hex(Buffer.from(finalBytes)),
        'the manifest must carry the FINAL bytes');
      assert.equal(entry.mode, '100755', 'the mode that survived the rename');
      assert.equal(entry.size, Buffer.byteLength(finalBytes));
      assert.equal(after.overlay.complete, true);
      assert.equal(after.overlay.eligible, true);

      // The temp path is gone, so it must not appear at all.
      assert.equal(entryFor(after.overlay, 'src/.alpha.ts.tmp'), undefined);
      // And the capture really did change between the two intervals.
      assert.notEqual(after.snapshot.manifestHash, before.snapshot.manifestHash);

      // NOT CLAIMED: that no capture can ever observe a partially written file.
      // This proves the settled state after an atomic replacement is captured
      // correctly; it does not test a concurrent non-atomic writer.
    });
  });

  test('repeating the capture with nothing changed is byte-for-byte identical', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "settled";\n');

      const first = session.take();
      const second = session.take();
      assert.deepEqual(second.overlay, first.overlay);
      assert.equal(second.snapshot.manifestHash, first.snapshot.manifestHash);
    });
  });
});

describe('missed observations are recovered by an explicit full scan', () => {
  test('a full scan after an unobserved stretch recovers every difference from B', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);
      const sibling = resolveWorktree(fixture.worktrees.b, IDS.projectId);
      const siblingBefore = observeParticipantState(sibling);

      // An EARLIER descendant commit, which no later observation can see with
      // `git diff HEAD`. It happens before the unobserved stretch, and no
      // capture is taken for it.
      writeFileSync(path.join(root, 'src/alpha.ts'), 'export const alpha = "committed-before-the-gap";\n');
      fixtureGit(root, ['add', 'src/alpha.ts']);
      fixtureGit(root, ['commit', '-q', '-m', 'Descendant commit during the unobserved stretch']);

      // The unobserved stretch itself: two files changed and a third deleted,
      // with no capture call and no event callback of any kind in between.
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "changed-unobserved";\n');
      writeFileSync(path.join(root, 'src/delta.ts'), 'export const delta = "changed-unobserved";\n');
      rmSync(path.join(root, 'docs/note.md'));

      // One explicit full scan, after the fact.
      const recovered = session.take();
      const seen = recovered.overlay.files.map((f) => `${f.operation} ${f.path}`).toSorted();
      assert.deepEqual(seen, [
        'delete docs/note.md',
        'upsert src/alpha.ts',
        'upsert src/delta.ts',
        'upsert src/gamma.ts',
      ], 'the full scan must recover the committed edit AND both unobserved edits AND the deletion');
      assert.equal(entryFor(recovered.overlay, 'src/gamma.ts').sha256,
        sha256Hex(Buffer.from('export const gamma = "changed-unobserved";\n')));
      assert.equal(recovered.overlay.complete, true);
      assert.equal(recovered.overlay.eligible, true);

      // Compared against a fresh complete capture taken from a fresh binding:
      // recovery is not an artefact of this session's accumulated state.
      const fresh = openSession(root, fixture.baseCommit).take();
      assert.deepEqual(fresh.overlay, recovered.overlay);
      assert.equal(fresh.snapshot.manifestHash, recovered.snapshot.manifestHash);

      // The sibling worktree was not touched by any of it.
      assertSiblingUnaffected(sibling, siblingBefore);
    });
  });

  test('negative control: an event-list-driven reconciler misses changes the full scan finds', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);

      writeFileSync(path.join(root, 'src/alpha.ts'), 'export const alpha = "observed";\n');
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "missed";\n');
      rmSync(path.join(root, 'docs/note.md'));

      const full = session.take();

      const eventDriven = reconcileFromEvents(full.overlay, ['src/alpha.ts']);
      assert.deepEqual(eventDriven.map((f) => f.path), ['src/alpha.ts']);
      assert.equal(full.overlay.files.length, 3);
      for (const missed of ['src/gamma.ts', 'docs/note.md']) {
        assert.ok(full.overlay.files.some((f) => f.path === missed), `full scan finds ${missed}`);
        assert.ok(!eventDriven.some((f) => f.path === missed), `event list misses ${missed}`);
      }
    });
  });
});

describe('commit and branch transitions keep the overlay relative to B', () => {
  test('committing a dirty edit does not remove it from the overlay, restoring B does', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);
      const edited = 'export const alpha = "edited-then-committed";\n';

      // 1. Dirty edit, captured while uncommitted.
      writeFileSync(path.join(root, 'src/alpha.ts'), edited);
      const dirty = session.take();
      assert.equal(entryFor(dirty.overlay, 'src/alpha.ts').sha256, sha256Hex(Buffer.from(edited)));

      // 2. Commit it on the descendant branch, then capture again.
      fixtureGit(root, ['add', 'src/alpha.ts']);
      fixtureGit(root, ['commit', '-q', '-m', 'Commit the dirty edit on session/a']);
      const committed = session.take();
      assert.equal(entryFor(committed.overlay, 'src/alpha.ts').sha256, sha256Hex(Buffer.from(edited)),
        'a committed edit stays in the overlay: it is still a difference from B');
      assert.notEqual(committed.overlay.baseCommit, undefined);
      assert.equal(committed.overlay.baseCommit, fixture.baseCommit);
      assert.equal(fixtureGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']), 'session/a');

      // Negative control: HEAD-relative diffing has gone blind to it.
      const diffHead = fixtureGit(root, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
      assert.ok(!diffHead.includes('src/alpha.ts'));

      // 3. Another saved edit after the commit. Both must be present together.
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "after-the-commit";\n');
      const both = session.take();
      assert.deepEqual(both.overlay.files.map((f) => f.path), ['src/alpha.ts', 'src/gamma.ts']);

      // 4. Restore the committed file to B's exact bytes. Its entry disappears
      //    even though HEAD still carries the commit.
      writeFileSync(path.join(root, 'src/alpha.ts'), BASELINE_FILES['src/alpha.ts']);
      const restored = session.take();
      assert.equal(entryFor(restored.overlay, 'src/alpha.ts'), undefined,
        'saved bytes equal B again, so there is nothing to report');
      assert.deepEqual(restored.overlay.files.map((f) => f.path), ['src/gamma.ts']);
      assert.notEqual(fixtureGit(root, ['rev-parse', 'HEAD']), fixture.baseCommit,
        'the commit is still on the branch; only the saved bytes went back to B');
      assert.equal(restored.overlay.eligible, true);
    });
  });
});

describe('recovery from unsupported source', () => {
  const mutations = [
    ['binary', (abs) => writeFileSync(abs, Buffer.from('mid-flight source\0bytes'))],
    ['file_too_large', (abs) => writeFileSync(abs, 'y'.repeat(2 * 1024 * 1024))],
    ['symlink', (abs, root) => {
      writeFileSync(path.join(root, 'src/link-target.ts'), 'export const target = true;\n');
      unlinkSync(abs);
      symlinkSync('link-target.ts', abs);
    }],
  ];

  for (const [reason, mutate] of mutations) {
    test(`supported -> ${reason} -> restored supported source emits the final bytes`, () => {
      withFixture((fixture) => {
        const root = fixture.worktrees.a;
        const session = openSession(root, fixture.baseCommit);
        const abs = path.join(root, 'src/alpha.ts');

        // 1. Supported edit: emits.
        writeFileSync(abs, 'export const alpha = "supported-first";\n');
        const supported = session.take();
        assert.equal(supported.overlay.eligible, true);
        assert.ok(supported.snapshot, 'the supported control must emit');

        // 2. The same tracked path becomes something the pilot cannot represent.
        mutate(abs, root);
        const unsupported = session.take();
        assert.equal(unsupported.overlay.unsupported.find((u) => u.path === 'src/alpha.ts')?.reason, reason,
          'the refusal must name the path and the reason');
        assert.equal(unsupported.overlay.complete, true, 'the state IS determined');
        assert.equal(unsupported.overlay.eligible, false, 'but the wire object cannot carry it');
        assert.equal(unsupported.snapshot, null, 'no snapshot may be emitted');
        assert.equal(unsupported.emitError.code, 'overlay_ineligible');
        assert.ok(unsupported.emitError.unsupported.some(
          (u) => u.path === 'src/alpha.ts' && u.reason === reason));

        // 3. Restored to ordinary supported source, with bytes that differ from
        //    B and from step 1, so a stale or cached answer cannot pass.
        if (reason === 'symlink') unlinkSync(abs);
        const finalBytes = 'export const alpha = "restored-after-unsupported";\n';
        writeFileSync(abs, finalBytes);
        const restored = session.take();
        assert.deepEqual(restored.overlay.unsupported, []);
        assert.equal(restored.overlay.eligible, true);
        assert.ok(restored.snapshot, 'restoration must emit again');
        assert.equal(entryFor(restored.overlay, 'src/alpha.ts').sha256, sha256Hex(Buffer.from(finalBytes)),
          'the emitted bytes must be the ACTUAL final bytes, not step 1 and not B');
        assert.notEqual(restored.snapshot.manifestHash, supported.snapshot.manifestHash);

        // No unsupported omission was ever encoded as a deletion, in any of the
        // three captures.
        for (const { overlay } of [supported, unsupported, restored]) {
          assert.equal(overlay.files.some(
            (f) => f.path === 'src/alpha.ts' && f.operation === 'delete'), false);
        }
      });
    });
  }

  test('a changed committed symlink is unsupported source, not a refusal or a deletion', () => {
    withFixture((fixture) => {
      const link = path.join(fixture.worktrees.a, BASELINE_SYMLINK_PATH);
      unlinkSync(link);
      symlinkSync('beta.ts', link);
      const session = openSession(fixture.worktrees.a, fixture.baseCommit);
      const { overlay, snapshot, emitError } = session.take();
      assert.equal(overlay.unsupported.find((u) => u.path === BASELINE_SYMLINK_PATH)?.reason,
        'baseline_symlink');
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.complete, true);
      assert.equal(overlay.eligible, false);
      assert.equal(entryFor(overlay, BASELINE_SYMLINK_PATH), undefined);
      assert.equal(snapshot, null);
      assert.equal(emitError.code, 'overlay_ineligible');
    }, { baselineExtras: true });
  });

  test('a removed committed gitlink is unsupported source, not a refusal or a deletion', () => {
    withFixture((fixture) => {
      rmSync(path.join(fixture.worktrees.a, BASELINE_GITLINK_PATH), { recursive: true, force: true });
      fixtureGit(fixture.worktrees.a, ['update-index', '--force-remove', BASELINE_GITLINK_PATH]);
      const session = openSession(fixture.worktrees.a, fixture.baseCommit);
      const { overlay, emitError } = session.take();
      assert.equal(overlay.unsupported.find((u) => u.path === BASELINE_GITLINK_PATH)?.reason, 'submodule');
      assert.deepEqual(overlay.refusals, []);
      assert.equal(entryFor(overlay, BASELINE_GITLINK_PATH), undefined,
        'an unrepresentable gitlink must never be encoded as a deletion');
      assert.equal(overlay.eligible, false);
      assert.equal(emitError.code, 'overlay_ineligible');
    }, { baselineExtras: true });
  });

  test('an ordinary edit alongside untouched baseline extras is emitted', () => {
    // What B holds and nobody touched is not part of the save.
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "edited.";\n');
      const { overlay, snapshot } = openSession(root, fixture.baseCommit).take();
      assert.ok(entryFor(overlay, 'src/gamma.ts'), 'the supported edit is still captured');
      assert.equal(overlay.eligible, true);
      assert.ok(snapshot);
    }, { baselineExtras: true });
  });
});

describe('preservation across a refusing interval, and recovery after it', () => {
  test('a capture that refuses an ancestor mutates nothing and the next scan recovers', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const session = openSession(root, fixture.baseCommit);
      const sibling = resolveWorktree(fixture.worktrees.b, IDS.projectId);
      const siblingBefore = observeParticipantState(sibling);

      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "before-the-refusal";\n');
      const healthy = session.take();
      assert.equal(healthy.overlay.eligible, true);

      // Deliberate fixture change between intervals: replace the tracked src/
      // directory with a symlink, so the whole subtree becomes undeterminable.
      renameSync(path.join(root, 'src'), path.join(fixture.scratch, 'parked-src'));
      symlinkSync(path.join(fixture.scratch, 'parked-src'), path.join(root, 'src'));

      // openSession asserts preservation across this interval too, which is the
      // point: a capture that refuses must still touch nothing.
      const refusing = session.take();
      assert.ok(refusing.overlay.refusals.some(
        (r) => r.path === 'src/gamma.ts' && r.reason === 'ancestor_symlink'));
      assert.deepEqual(refusing.overlay.files.filter((f) => f.path.startsWith('src/')), [],
        'no descendant of a refused ancestor may be emitted, as upsert or delete');
      assert.equal(refusing.overlay.complete, false);
      assert.equal(refusing.overlay.eligible, false);
      assert.equal(refusing.snapshot, null);
      assert.equal(refusing.emitError.code, 'overlay_ineligible');

      // Restore the real directory; the next explicit scan recovers fully.
      unlinkSync(path.join(root, 'src'));
      renameSync(path.join(fixture.scratch, 'parked-src'), path.join(root, 'src'));
      const recovered = session.take();
      assert.deepEqual(recovered.overlay, healthy.overlay);
      assert.equal(recovered.snapshot.manifestHash, healthy.snapshot.manifestHash);

      assertSiblingUnaffected(sibling, siblingBefore);
    });
  });
});
