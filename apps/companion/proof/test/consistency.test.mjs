// CMP-01 capture consistency and preservation audit.
// Local, offline, synthetic fixtures owned by this file. Zero dependencies.
//
// WHY THIS FILE EXISTS. `captureOverlay` runs in stages, and the gap between
// them is where a scanner's real guarantees live:
//
//   1. resolve B, assert HEAD descends from B          (git rev-parse, merge-base)
//   2. read the baseline tree of B                     (git ls-tree)
//   3. ENUMERATE the working set ONCE                  (git ls-files, twice)
//   4. per candidate, in code-point order:
//        classify by baseline tree mode -> lstat ancestors -> lstat leaf
//        -> open(O_NOFOLLOW) -> fstat -> read -> fstat -> re-verify ancestors
//        -> sniff binary -> hash -> compare against B's blob -> charge budget
//   5. sort, account, decide `complete` / `eligible`
//   6. buildSnapshot: refuse if ineligible, else canonicalize and hash
//
// Step 3 happens once; step 4 walks the paths one at a time afterwards. So the
// scan spans an interval, not an instant, and anything the participant saves
// during that interval lands on one side of it or the other. docs/SNAPSHOTS.md
// already says so — "a best-effort stable saved snapshot, not an OS-wide atomic
// transaction" — and these tests pin what that actually means in this code, so
// no future consumer reads the manifest as a filesystem-wide atomic snapshot.
//
// WHAT IS ASSERTED HERE is the guarantee the implementation actually makes:
//   - every emitted hash and size match the exact bytes that entry was read
//     from, and a file that changes during its OWN read is refused, never
//     emitted with a hash that matches nothing;
//   - manifestHash covers the whole canonical manifest except manifestHash,
//     sessionId and sequence included;
//   - participant HEAD, refs and private index bytes survive every capture.
//
// WHAT IS NOT ASSERTED, because the mechanism does not provide it: that all
// entries in one manifest come from a single filesystem instant. Several tests
// below deliberately demonstrate the opposite. That is a documented limitation,
// not a defect, and it is NOT weakened anywhere else.
//
// Sequence semantics are the SERVER's (docs/SNAPSHOTS.md: monotonic per session,
// same sequence + same manifest idempotent, same sequence + different content
// conflicts). Nothing here implements, redefines or claims them; the only claim
// is that `sequence` participates in manifest identity.
//
// Barriers are deterministic: an fs patch fires exactly when capture opens a
// named path, so a later-sorted path is guaranteed to be read after the change.
// No sleeps, no threads, no wall-clock timing.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

import { buildSnapshot, canonicalJson, captureOverlay, sha256Hex } from '../lib/capture.mjs';
import {
  BASELINE_BINARY_PATH, BASELINE_FILES, BASELINE_OVERSIZE_PATH,
  createFixture, destroyFixture, fixtureGit,
} from '../lib/fixture.mjs';
import { withPatchedFs } from '../lib/faults.mjs';
import { observeParticipantState } from '../lib/preserve.mjs';
import { resolveWorktree } from '../lib/worktree.mjs';

const IDS = {
  projectId: 'cmp01.consistency',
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
 * A deterministic barrier. `action` runs exactly once, immediately after
 * capture opens `triggerPath` and therefore strictly between that file's read
 * and the read of any path sorting after it.
 */
function onOpenOf(root, triggerPath, action) {
  const absolute = path.join(root, triggerPath);
  let fired = false;
  return {
    openSync: (original) => function patched(file, ...rest) {
      const fd = original.call(null, file, ...rest);
      if (!fired && String(file) === absolute) {
        fired = true;
        action();
      }
      return fd;
    },
  };
}

/**
 * A deterministic barrier that mutates a file WHILE that same file is being
 * read: it fires on the first `readSync` against the descriptor capture opened
 * for `targetPath`, i.e. after the pre-read fstat and before the post-read one.
 *
 * @param {{once?: boolean}} [options] `once: true` mutates only on the first
 *   capture attempt, so the built-in retry converges on a stable file.
 */
function onReadOf(root, targetPath, mutate, { once = false } = {}) {
  const absolute = path.join(root, targetPath);
  const watched = new Set();
  let fires = 0;
  return {
    openSync: (original) => function patched(file, ...rest) {
      const fd = original.call(null, file, ...rest);
      if (String(file) === absolute) watched.add(fd);
      return fd;
    },
    readSync: (original) => function patched(fd, ...rest) {
      if (watched.has(fd) && !(once && fires > 0)) {
        watched.delete(fd);
        fires += 1;
        mutate();
      }
      return original.call(null, fd, ...rest);
    },
  };
}

/** Git-side participant state: the part no barrier of ours ever touches. */
function gitState(binding) {
  const { head, refs, indexDigest } = observeParticipantState(binding);
  return { head, refs, indexDigest };
}

// Candidates are visited in code-point order, so a barrier fired on
// `src/alpha.ts` is guaranteed to precede the read of `src/gamma.ts`.
const TRIGGER = 'src/alpha.ts';
const LATER = 'src/gamma.ts';

describe('per-entry consistency: an emitted hash always matches the bytes it was read from', () => {
  test('a file changed during its OWN read is refused, never emitted', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      const target = path.join(root, TRIGGER);
      const before = gitState(binding);

      // Mutates on EVERY read attempt, so all four tries see a moving file.
      let n = 0;
      const overlay = withPatchedFs(
        onReadOf(root, TRIGGER, () => {
          n += 1;
          writeFileSync(target, `export const alpha = "moving-${n}-${'p'.repeat(n)}";\n`);
        }),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      assert.equal(overlay.refusals.find((r) => r.path === TRIGGER)?.reason, 'changed_during_capture');
      assert.equal(entryFor(overlay, TRIGGER), undefined, 'a moving file must not be emitted at all');
      assert.equal(overlay.complete, false);
      assert.equal(overlay.eligible, false);
      assert.throws(() => buildSnapshot({ ...IDS, overlay }), (e) => e.code === 'overlay_ineligible');
      assert.ok(n > 1, 'the retry path was exercised');

      // Only our barrier touched the working file; capture touched no Git state.
      assert.deepEqual(gitState(binding), before);
    });
  });

  test('a single mid-read change is absorbed by the retry, and the emitted hash matches the settled bytes', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const target = path.join(root, TRIGGER);
      const settled = 'export const alpha = "settled-after-one-disturbance";\n';

      const overlay = withPatchedFs(
        onReadOf(root, TRIGGER, () => writeFileSync(target, settled), { once: true }),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      const entry = entryFor(overlay, TRIGGER);
      assert.ok(entry, 'the retry must converge and emit');
      assert.equal(entry.sha256, sha256Hex(readFileSync(target)), 'hash must match the bytes on disk');
      assert.equal(entry.sha256, sha256Hex(Buffer.from(settled)));
      assert.equal(entry.size, Buffer.byteLength(settled));
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.eligible, true);
    });
  });

  test('the reported mode comes from the descriptor the bytes came from, not the earlier lstat', () => {
    // chmod DURING the file's own read: the leaf lstat already saw 100644, the
    // post-read fstat sees 100755. The bytes are taken from that same
    // descriptor, so reporting the descriptor's mode keeps mode and bytes
    // describing one observation. chmod moves ctime, not size or mtime, so the
    // changed_during_capture detector correctly does not fire.
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const target = path.join(root, TRIGGER);
      const edited = 'export const alpha = "mode-during-read";\n';
      writeFileSync(target, edited);

      const overlay = withPatchedFs(
        onReadOf(root, TRIGGER, () => chmodSync(target, 0o755)),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      const entry = entryFor(overlay, TRIGGER);
      assert.ok(entry, 'the file must still be emitted: chmod is not a content change');
      assert.equal(entry.mode, '100755', 'the descriptor mode, observed after the read, is what is reported');
      assert.equal(entry.sha256, sha256Hex(Buffer.from(edited)));
      assert.deepEqual(overlay.refusals, [], 'chmod moves ctime only, so it is not a content change');
    });
  });

  test('every upserted entry matches its file byte-for-byte, size and mode included', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, TRIGGER), 'export const alpha = "one";\n');
      writeFileSync(path.join(root, LATER), 'export const gamma = "two";\n');
      chmodSync(path.join(root, 'scripts/run.sh'), 0o755);

      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const upserts = overlay.files.filter((f) => f.operation === 'upsert');
      assert.ok(upserts.length >= 3);
      for (const entry of upserts) {
        const bytes = readFileSync(path.join(root, entry.path));
        assert.equal(entry.sha256, sha256Hex(bytes), `${entry.path} hash must match its bytes`);
        assert.equal(entry.size, bytes.length, `${entry.path} size must match its bytes`);
        const executable = (statSync(path.join(root, entry.path)).mode & 0o111) !== 0;
        assert.equal(entry.mode, executable ? '100755' : '100644', `${entry.path} mode`);
      }
    });
  });
});

describe('the scan spans an interval, not an instant (documented limitation, pinned)', () => {
  test('a later-sorted file changed mid-scan is captured in its NEW state, alongside an earlier file in its OLD one', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      const alphaOld = 'export const alpha = "instant-one";\n';
      const gammaOld = 'export const gamma = "instant-one";\n';
      const gammaNew = 'export const gamma = "instant-two";\n';
      writeFileSync(path.join(root, TRIGGER), alphaOld);
      writeFileSync(path.join(root, LATER), gammaOld);
      const before = gitState(binding);

      // Fires the moment alpha is opened: gamma is read strictly afterwards.
      const overlay = withPatchedFs(
        onOpenOf(root, TRIGGER, () => writeFileSync(path.join(root, LATER), gammaNew)),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      // Both entries are individually correct...
      assert.equal(entryFor(overlay, TRIGGER).sha256, sha256Hex(Buffer.from(alphaOld)));
      assert.equal(entryFor(overlay, LATER).sha256, sha256Hex(Buffer.from(gammaNew)));
      // ...but they come from DIFFERENT filesystem instants. A single-instant
      // snapshot taken when alpha was read would have carried gammaOld.
      assert.notEqual(sha256Hex(Buffer.from(gammaNew)), sha256Hex(Buffer.from(gammaOld)));
      assert.equal(overlay.complete, true);
      assert.equal(overlay.eligible, true,
        'the manifest is emitted: it is a best-effort saved snapshot, NOT an atomic filesystem transaction');
      assert.deepEqual(gitState(binding), before);
    });
  });

  test('a file deleted mid-scan is reported deleted even though it exists again afterwards', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const gamma = path.join(root, LATER);

      const overlay = withPatchedFs(
        onOpenOf(root, TRIGGER, () => rmSync(gamma)),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.equal(entryFor(overlay, LATER).operation, 'delete');

      // Recreate it. The manifest already emitted says "deleted" while the file
      // is present on disk: the manifest describes the scan interval, not now.
      writeFileSync(gamma, BASELINE_FILES[LATER]);
      const rescan = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.equal(entryFor(rescan, LATER), undefined, 'a later explicit rescan is authoritative again');
    });
  });

  test('a rename mid-scan reads as a pure deletion, because enumeration already happened', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const renamed = 'src/gamma-renamed.ts';

      const overlay = withPatchedFs(
        onOpenOf(root, TRIGGER, () => renameSync(path.join(root, LATER), path.join(root, renamed))),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      assert.equal(entryFor(overlay, LATER).operation, 'delete', 'the old path is gone by the time it is visited');
      assert.equal(entryFor(overlay, renamed), undefined,
        'the new path was created after enumeration, so this scan cannot see it');

      // The next explicit scan sees both halves. This is exactly why the
      // approved design reconciles by full rescan rather than by events alone.
      const rescan = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.equal(entryFor(rescan, LATER).operation, 'delete');
      assert.equal(entryFor(rescan, renamed).operation, 'upsert');
      assert.equal(entryFor(rescan, renamed).sha256, sha256Hex(Buffer.from(BASELINE_FILES[LATER])));
    });
  });

  test('an executable bit flipped after enumeration is still caught by the same scan', () => {
    // Enumeration lists paths, not modes, so a chmod landing after step 3 is
    // still seen when the path itself is visited. This does NOT distinguish the
    // leaf lstat from the post-read fstat; the test below that one does.
    withFixture((fixture) => {
      const root = fixture.worktrees.a;

      const overlay = withPatchedFs(
        onOpenOf(root, TRIGGER, () => chmodSync(path.join(root, LATER), 0o755)),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      const entry = entryFor(overlay, LATER);
      assert.ok(entry, 'a mode-only change is still a difference from B');
      assert.equal(entry.mode, '100755');
      assert.equal(entry.sha256, sha256Hex(Buffer.from(BASELINE_FILES[LATER])), 'bytes still equal B');
    });
  });
});

describe('saved working-tree bytes are the source, never the index', () => {
  test('a file staged with one content and saved with another is captured as SAVED', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const target = path.join(root, TRIGGER);
      const binding = resolveWorktree(root, IDS.projectId);
      const stagedText = 'export const alpha = "staged-copy";\n';
      const savedText = 'export const alpha = "saved-copy-differs";\n';

      writeFileSync(target, stagedText);
      fixtureGit(root, ['add', TRIGGER]);
      writeFileSync(target, savedText);

      const before = observeParticipantState(binding);
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.deepEqual(observeParticipantState(binding), before,
        'capture must not refresh or rewrite the participant index');

      // The index really does hold the other content: the test would be
      // meaningless if staged and saved happened to agree.
      assert.equal(fixtureGit(root, ['show', `:${TRIGGER}`]), stagedText.trimEnd());
      assert.equal(entryFor(overlay, TRIGGER).sha256, sha256Hex(Buffer.from(savedText)));
      assert.notEqual(entryFor(overlay, TRIGGER).sha256, sha256Hex(Buffer.from(stagedText)));
    });
  });

  test('a staged deletion whose file is still saved on disk is an upsert, not a deletion', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const target = path.join(root, TRIGGER);
      const restored = 'export const alpha = "restored-after-staged-delete";\n';

      fixtureGit(root, ['rm', '-q', '--cached', TRIGGER]);
      writeFileSync(target, restored);

      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const entry = entryFor(overlay, TRIGGER);
      assert.equal(entry.operation, 'upsert', 'the file is saved on disk, so it is not deleted');
      assert.equal(entry.sha256, sha256Hex(Buffer.from(restored)));
    });
  });
});

/** Capture worktree A of a fixture with default limits. */
const overlayOf = (fixture) => captureOverlay({
  root: fixture.worktrees.a, baseCommit: fixture.baseCommit,
});

describe('manifest identity covers the whole canonical manifest except manifestHash', () => {
  test('manifestHash is the SHA-256 of the canonical body with manifestHash removed', () => {
    withFixture((fixture) => {
      writeFileSync(path.join(fixture.worktrees.a, TRIGGER), 'export const alpha = "identity";\n');
      const snapshot = buildSnapshot({ ...IDS, overlay: overlayOf(fixture) });
      const { manifestHash, ...body } = snapshot;
      assert.equal(manifestHash, sha256Hex(Buffer.from(canonicalJson(body), 'utf8')));
      assert.ok(!canonicalJson(body).includes('manifestHash'), 'the hashed body excludes only manifestHash');
      // Every other wire field is inside the hashed body.
      assert.deepEqual(Object.keys(body).toSorted(), [
        'baseCommit', 'epochId', 'files', 'intentRevision', 'projectId',
        'protocolVersion', 'sequence', 'sessionId', 'specRevision',
      ]);
    });
  });

  test('changing ONLY sequence changes the manifest hash', () => {
    withFixture((fixture) => {
      const overlay = overlayOf(fixture);
      const one = buildSnapshot({ ...IDS, sequence: 1, overlay });
      const two = buildSnapshot({ ...IDS, sequence: 2, overlay });
      assert.notEqual(two.manifestHash, one.manifestHash);
      assert.deepEqual(two.files, one.files, 'only the sequence differed');
      // NOT claimed here: monotonicity, duplicate idempotence, conflict on the
      // same sequence with different content, or epoch reset. Those are server
      // rules in docs/SNAPSHOTS.md and no persistence exists in this proof.
    });
  });

  test('changing ONLY one identity field at a time changes the manifest hash', () => {
    withFixture((fixture) => {
      const overlay = overlayOf(fixture);
      const base = buildSnapshot({ ...IDS, overlay });
      const variants = {
        sessionId: 'session.b',
        projectId: 'cmp01.other',
        epochId: 'epoch.2',
        specRevision: 2,
        intentRevision: 2,
      };
      for (const [field, value] of Object.entries(variants)) {
        const changed = buildSnapshot({ ...IDS, [field]: value, overlay });
        assert.notEqual(changed.manifestHash, base.manifestHash, `${field} must be in manifest identity`);
      }
    });
  });

  test('identical inputs produce an identical hash (determinism, not retry semantics)', () => {
    withFixture((fixture) => {
      const overlay = overlayOf(fixture);
      assert.equal(
        buildSnapshot({ ...IDS, overlay }).manifestHash,
        buildSnapshot({ ...IDS, overlay }).manifestHash,
      );
      // This is a determinism property of the local hash function. It is NOT
      // evidence of wire retry or idempotent resubmission behaviour.
    });
  });
});

describe('baseline-unrepresentable source is wider than symlink and gitlink tree modes', () => {
  test('an UNCHANGED binary and an UNCHANGED oversize file committed in B keep every capture ineligible', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      // Nothing is touched: the worktree is exactly B.
      const pristine = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const reasons = new Map(pristine.unsupported.map((u) => [u.path, u.reason]));
      assert.equal(reasons.get(BASELINE_BINARY_PATH), 'binary');
      assert.equal(reasons.get(BASELINE_OVERSIZE_PATH), 'file_too_large');
      assert.deepEqual(pristine.files, [], 'nothing changed, so there is nothing to report');
      assert.deepEqual(pristine.refusals, []);
      assert.equal(pristine.complete, true);
      assert.equal(pristine.eligible, false, 'unchanged-but-unrepresentable baseline source still blocks emission');
      assert.throws(() => buildSnapshot({ ...IDS, overlay: pristine }), (e) => e.code === 'overlay_ineligible');

      // A rescan cannot clear it, and neither can an ordinary supported edit:
      // the blocking source is in B itself.
      writeFileSync(path.join(root, TRIGGER), 'export const alpha = "supported edit";\n');
      const after = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.ok(entryFor(after, TRIGGER), 'the supported edit is captured correctly');
      assert.equal(after.eligible, false, 'but the capture stays ineligible under fixed B');
      // Conservative refusal is retained deliberately. No exclusion is widened,
      // no wire field is added, and no omission is encoded as a deletion.
      assert.equal(after.files.some((f) => f.operation === 'delete'), false);
    }, { baselineBlobs: true });
  });
});

describe('preservation boundary: capture writes nothing, our barriers own their own edits', () => {
  test('HEAD, refs and private index bytes survive a capture that refused a moving file', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      const sibling = resolveWorktree(fixture.worktrees.b, IDS.projectId);
      const beforeSelf = observeParticipantState(binding);
      const beforeSibling = observeParticipantState(sibling);

      withPatchedFs(
        onReadOf(root, TRIGGER, () => writeFileSync(path.join(root, TRIGGER), 'moved\n')),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      const afterSelf = observeParticipantState(binding);
      assert.equal(afterSelf.head, beforeSelf.head);
      assert.equal(afterSelf.refs, beforeSelf.refs);
      assert.equal(afterSelf.indexDigest, beforeSelf.indexDigest);
      // Exactly one working file differs, and it is the one OUR barrier wrote.
      const changed = Object.keys(afterSelf.files)
        .filter((p) => JSON.stringify(afterSelf.files[p]) !== JSON.stringify(beforeSelf.files[p]));
      assert.deepEqual(changed, [TRIGGER], 'capture itself modified nothing');

      // The sibling is compared by its own worktree-private state. `refs` is
      // deliberately excluded across an interval in which another worktree may
      // legitimately advance its own branch; within a single capture interval
      // (openSession in recapture.test.mjs) `refs` IS still asserted unchanged.
      const afterSibling = observeParticipantState(sibling);
      assert.equal(afterSibling.head, beforeSibling.head);
      assert.equal(afterSibling.indexDigest, beforeSibling.indexDigest);
      assert.deepEqual(afterSibling.files, beforeSibling.files);
    });
  });

  test('a capture with no interference leaves the whole observed state identical, refs included', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      writeFileSync(path.join(root, TRIGGER), 'export const alpha = "quiet";\n');
      const before = observeParticipantState(binding);
      captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.deepEqual(observeParticipantState(binding), before);
    });
  });
});
