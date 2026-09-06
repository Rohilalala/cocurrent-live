// CMP-01 FIX-02 regressions for coordinator finding R4, plus the code-point
// path-ordering fixture required by snapshot-contract-clarification-01.
// Synthetic fixtures only, offline.
//
// The defect: every known omission left a capture eligible, so a tracked source
// file that became binary, oversized or a symlink vanished from a schema-valid
// Snapshot whose manifest hash was identical to the unchanged capture's. A
// consumer would keep using stale baseline text with no wire-level signal.
import assert from 'node:assert/strict';
import { chmodSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

import {
  buildSnapshot, canonicalJson, captureOverlay, compareCodePoints, sha256Hex,
} from '../lib/capture.mjs';
import {
  applyUnicodeOrderingCase, createFixture, destroyFixture,
  UNICODE_ASTRAL_PATH, UNICODE_BMP_PATH,
} from '../lib/fixture.mjs';

const IDS = {
  projectId: 'review.project',
  sessionId: 'review.session',
  epochId: 'review.epoch',
  sequence: 1,
  specRevision: 1,
  intentRevision: 1,
};

function withFixture(fn) {
  const fixture = createFixture();
  try {
    return fn(fixture);
  } finally {
    destroyFixture(fixture);
  }
}

/** Capture, then try to emit. Mirrors the coordinator diagnostic's shape. */
function take(root, baseCommit) {
  const overlay = captureOverlay({ root, baseCommit });
  try {
    return { emitted: true, overlay, snapshot: buildSnapshot({ ...IDS, overlay }) };
  } catch (error) {
    return { emitted: false, overlay, code: error.code, error };
  }
}

describe('R4: unsupported relevant source cannot be erased from wire identity', () => {
  // Each case turns a TRACKED, ordinary source file into something the pilot
  // cannot represent. Under the reviewed code all three emitted an eligible,
  // schema-valid Snapshot with no entry for the path.
  const mutations = [
    ['binary', (abs) => writeFileSync(abs, Buffer.from('changed source\0one'))],
    ['file_too_large', (abs) => writeFileSync(abs, 'y'.repeat(2 * 1024 * 1024))],
    ['symlink', (abs, root) => {
      writeFileSync(path.join(root, 'src/other.ts'), 'export const other = true;\n');
      unlinkSync(abs);
      symlinkSync('other.ts', abs);
    }],
  ];

  for (const [reason, mutate] of mutations) {
    test(`tracked source replaced by ${reason} blocks wire emission`, () => {
      withFixture((fixture) => {
        const root = fixture.worktrees.a;
        const abs = path.join(root, 'src/alpha.ts');

        const before = take(root, fixture.baseCommit);
        assert.equal(before.emitted, true, 'the pristine control must still emit');

        mutate(abs, root);
        const after = take(root, fixture.baseCommit);

        // Explicit local diagnostic naming the path and why.
        assert.equal(after.overlay.unsupported.find((u) => u.path === 'src/alpha.ts')?.reason, reason);
        // The state IS known, so the capture is complete...
        assert.equal(after.overlay.complete, true);
        // ...but it must not be presented as a wire snapshot.
        assert.equal(after.overlay.eligible, false);
        assert.equal(after.emitted, false);
        assert.equal(after.code, 'overlay_ineligible');
        assert.ok(after.error.unsupported.some((u) => u.path === 'src/alpha.ts'));
      });
    });
  }

  test('two different unsupported contents cannot share the unchanged manifest hash', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const abs = path.join(root, 'src/alpha.ts');

      const unchanged = take(root, fixture.baseCommit);
      writeFileSync(abs, Buffer.from('changed source\0one'));
      const first = take(root, fixture.baseCommit);
      writeFileSync(abs, Buffer.from('different source\0two'));
      const second = take(root, fixture.baseCommit);

      // The old failure mode was three identical manifest hashes. There is now
      // no manifest at all for the two unsupported captures, so no consumer can
      // mistake them for the unchanged baseline.
      assert.equal(unchanged.emitted, true);
      assert.equal(first.emitted, false);
      assert.equal(second.emitted, false);
      assert.equal(first.snapshot, undefined);
      assert.equal(second.snapshot, undefined);
    });
  });

  test('a NEW unsupported source file is surfaced, not silently omitted', () => {
    // Control for the enumeration path: an untracked addition that the pilot
    // cannot represent must also be named and must also block emission.
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'src/added.bin'), Buffer.from([0x41, 0x00, 0x42]));
      const result = take(root, fixture.baseCommit);
      assert.equal(result.overlay.unsupported.find((u) => u.path === 'src/added.bin')?.reason, 'binary');
      assert.equal(result.emitted, false);
      assert.equal(result.code, 'overlay_ineligible');
    });
  });

  test('positive control: an ordinary supported edit still emits', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'src/alpha.ts'), 'export const alpha = "edited";\n');
      const result = take(root, fixture.baseCommit);
      assert.deepEqual(result.overlay.unsupported, []);
      assert.equal(result.overlay.eligible, true);
      assert.equal(result.emitted, true);
      const entry = result.snapshot.files.find((f) => f.path === 'src/alpha.ts');
      assert.equal(entry.sha256, sha256Hex(Buffer.from('export const alpha = "edited";\n')));
    });
  });

  test('positive control: an excluded build artifact does not block emission', () => {
    // A known policy exclusion carries no source meaning, so it must remain
    // harmless. This is the distinction R4 requires be preserved.
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'dist/generated.js'), 'module.exports = "rebuilt";\n');
      writeFileSync(path.join(root, '.env.local'), 'TRACKED_SECRET_LOOKING_VALUE=changed\n');
      writeFileSync(path.join(root, 'src/alpha.ts'), 'export const alpha = "edited";\n');
      const result = take(root, fixture.baseCommit);
      const excluded = new Set(result.overlay.excluded.map((e) => e.path));
      assert.ok(excluded.has('dist/generated.js'));
      assert.ok(excluded.has('.env.local'));
      assert.deepEqual(result.overlay.unsupported, []);
      assert.equal(result.overlay.eligible, true);
      assert.equal(result.emitted, true);
    });
  });

  test('an executable-mode change on a supported file is still emitted', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      chmodSync(path.join(root, 'scripts/run.sh'), 0o755);
      const result = take(root, fixture.baseCommit);
      assert.equal(result.emitted, true);
      assert.equal(result.snapshot.files.find((f) => f.path === 'scripts/run.sh').mode, '100755');
    });
  });
});

describe('code-point path ordering (snapshot-contract-clarification-01)', () => {
  test('the comparator orders by code point, not UTF-16 code unit', () => {
    // U+FFFD is 65533; U+1F600 is 128512, so code-point order puts U+FFFD first.
    // JavaScript's default comparison sees the leading surrogate 0xD83D (55357)
    // and reverses them, which is the bug this comparator exists to avoid.
    assert.equal(compareCodePoints(UNICODE_BMP_PATH, UNICODE_ASTRAL_PATH), -1);
    assert.ok(UNICODE_ASTRAL_PATH < UNICODE_BMP_PATH, 'default JS ordering disagrees, as expected');
    assert.equal(compareCodePoints('a', 'a'), 0);
    assert.equal(compareCodePoints('a', 'ab'), -1);
  });

  test('a real non-BMP path sorts after a BMP path in the manifest', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const [bmp, astral] = applyUnicodeOrderingCase(root);
      const result = take(root, fixture.baseCommit);
      assert.equal(result.emitted, true);
      const paths = result.snapshot.files.map((f) => f.path);
      assert.ok(paths.includes(bmp) && paths.includes(astral), 'both unicode paths captured');
      assert.ok(paths.indexOf(bmp) < paths.indexOf(astral),
        'code-point order must place the BMP path first');
      // And the whole manifest is in code-point order.
      assert.deepEqual(paths, [...paths].sort(compareCodePoints));
    });
  });

  test('canonical JSON sorts object keys by code point too', () => {
    const encoded = canonicalJson({ '\u{1F600}': 1, '�': 2 });
    assert.equal(encoded.indexOf('�'), encoded.indexOf('"') + 1,
      'the BMP key must be encoded first');
  });
});
