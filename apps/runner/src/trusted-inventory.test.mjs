// Tests for the trusted-file inventory verifier.
//
// Synthetic trees only, built per test under a fresh scratch directory. The
// real trusted sources are read READ-ONLY out of Git at the recorded commit;
// nothing is executed, no candidate or harness is run, and no unrelated file is
// read. Participant data is untouched.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InventoryUsageError, isSafeInventoryPath, verifyTrustedInventory,
} from './trusted-inventory.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SOURCE = JSON.parse(readFileSync(path.join(HERE, 'fixtures/trusted-inventory-source.json'), 'utf8'));
const INVENTORY = SOURCE.inventory.map(({ path: p, sha256 }) => ({ path: p, sha256 }));

/** Read one blob out of the recorded commit, read-only, without checking it out. */
function blobAt(relPathUnderPackage) {
  return execFileSync('git', ['show', `${SOURCE.sourceCommit}:packages/analysis/${relPathUnderPackage}`], {
    cwd: REPO, maxBuffer: 1 << 24,
  });
}

/** Materialise the real trusted tree, preserving the import-bearing layout. */
function materialiseTrustedRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'trusted-root-'));
  for (const entry of INVENTORY) {
    const target = path.join(root, entry.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, blobAt(entry.path));
  }
  return root;
}

describe('the recorded fixture matches the source commit', () => {
  test('every digest re-derives from the raw bytes at the recorded commit', () => {
    // Guards the copy against drift: if the source package legitimately changes,
    // this fails loudly instead of verifying a stale expectation forever.
    for (const entry of INVENTORY) {
      const bytes = blobAt(entry.path);
      const actual = createHash('sha256').update(bytes).digest('hex');
      assert.equal(actual, entry.sha256, `${entry.path} drifted from ${SOURCE.sourceCommit}`);
    }
    assert.equal(INVENTORY.length, 3);
  });

  test('the harness entry really does import the sibling account modules', () => {
    // The layout is load-bearing, so assert it rather than assume it.
    const harness = blobAt('fixtures/trusted-check/harness/run-check.mjs').toString('utf8');
    assert.match(harness, /from '\.\.\/\.\.\/account\/contract\.ts'/);
    assert.match(harness, /from '\.\.\/\.\.\/account\/scenario\.ts'/);
  });
});

describe('verifying the real three-file trusted inventory', () => {
  test('an untouched trusted root verifies completely', () => {
    const root = materialiseTrustedRoot();
    try {
      const result = verifyTrustedInventory(root, INVENTORY);
      assert.equal(result.verified, true, JSON.stringify(result.observations));
      assert.deepEqual(result.matched, INVENTORY.map((e) => e.path));
      assert.deepEqual(result.observations, []);
      assert.ok(result.bytesHashed > 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a single tampered byte is detected, and restoring the file clears it', () => {
    const root = materialiseTrustedRoot();
    try {
      const target = path.join(root, 'fixtures/account/contract.ts');
      const original = readFileSync(target);

      // Append one byte. Nothing about the path or the layout changes.
      writeFileSync(target, Buffer.concat([original, Buffer.from('\n')]));
      const tampered = verifyTrustedInventory(root, INVENTORY);
      assert.equal(tampered.verified, false);
      assert.equal(tampered.observations.length, 1);
      assert.equal(tampered.observations[0].path, 'fixtures/account/contract.ts');
      assert.equal(tampered.observations[0].problem, 'digest_mismatch');
      assert.equal(tampered.observations[0].expected, INVENTORY.find((e) => e.path.endsWith('contract.ts')).sha256);
      assert.notEqual(tampered.observations[0].actual, tampered.observations[0].expected);
      // The other two still matched, so the report is per-file, not all-or-nothing.
      assert.equal(tampered.matched.length, 2);

      writeFileSync(target, original);
      assert.equal(verifyTrustedInventory(root, INVENTORY).verified, true, 'restoration must clear the observation');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a missing file is reported as missing, not as a mismatch', () => {
    const root = materialiseTrustedRoot();
    try {
      rmSync(path.join(root, 'fixtures/trusted-check/harness/run-check.mjs'));
      const result = verifyTrustedInventory(root, INVENTORY);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'missing');
      assert.equal(result.observations[0].actual, null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a flattened layout fails, because the relative layout is load-bearing', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'flat-root-'));
    try {
      for (const entry of INVENTORY) {
        writeFileSync(path.join(root, path.basename(entry.path)), blobAt(entry.path));
      }
      const result = verifyTrustedInventory(root, INVENTORY);
      assert.equal(result.verified, false);
      assert.equal(result.observations.length, 3);
      assert.ok(result.observations.every((o) => o.problem === 'missing'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/** Materialize a fixture tree and its matching declared inventory. */
function tree(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'inv-'));
  const inventory = [];
  for (const [rel, bytes] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    inventory.push({ path: rel, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return { root, inventory };
}

describe('byte-exactness, including binary and multibyte content', () => {
  test('binary bytes, NUL bytes and multibyte text all verify exactly', () => {
    const { root, inventory } = tree({
      'bin/blob.dat': Buffer.from([0x00, 0xff, 0x10, 0x00, 0x7f, 0x80]),
      'text/multibyte.txt': Buffer.from('héllo-😀-\u{10000}-ok\n', 'utf8'),
      'text/empty.txt': Buffer.alloc(0),
    });
    try {
      assert.equal(verifyTrustedInventory(root, inventory).verified, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a line-ending change is a mismatch, because bytes are compared and not normalized text', () => {
    const { root, inventory } = tree({ 'a.txt': Buffer.from('one\ntwo\n', 'utf8') });
    try {
      writeFileSync(path.join(root, 'a.txt'), Buffer.from('one\r\ntwo\r\n', 'utf8'));
      const result = verifyTrustedInventory(root, inventory);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'digest_mismatch');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a mode change alone does not alter the bytes', () => {
    const { root, inventory } = tree({ 'run.sh': Buffer.from('#!/bin/sh\necho hi\n', 'utf8') });
    try {
      chmodSync(path.join(root, 'run.sh'), 0o755);
      assert.equal(verifyTrustedInventory(root, inventory).verified, true,
        'this verifier answers a byte question; mode is a separate concern');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/** A directory with no declared files, used by the refusal cases. */
function emptyRoot() { return mkdtempSync(path.join(tmpdir(), 'inv-empty-')); }

describe('refusals: paths, digests and non-regular files', () => {
  test('unsafe declared paths are refused without touching the filesystem', () => {
    const root = emptyRoot();
    try {
      const bad = ['', '/etc/passwd', '../escape.ts', 'a/../../b', './a', 'a//b', 'a\\b', 'a\0b', 'C:/x', '.', '..'];
      for (const p of bad) {
        assert.equal(isSafeInventoryPath(p), false, `${JSON.stringify(p)} must be unsafe`);
        const result = verifyTrustedInventory(root, [{ path: p, sha256: 'a'.repeat(64) }]);
        assert.equal(result.observations[0].problem, 'invalid_path', `${JSON.stringify(p)}`);
      }
      assert.equal(isSafeInventoryPath('fixtures/account/contract.ts'), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('malformed digests are refused', () => {
    const root = emptyRoot();
    try {
      for (const d of ['', 'zz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'sha256:' + 'a'.repeat(64), null, 42]) {
        const result = verifyTrustedInventory(root, [{ path: 'a.txt', sha256: d }]);
        assert.equal(result.observations[0].problem, 'invalid_digest', `${String(d)}`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a duplicate declared path is refused rather than silently deduplicated', () => {
    const root = emptyRoot();
    try {
      writeFileSync(path.join(root, 'a.txt'), 'a');
        const digest = createHash('sha256').update('a').digest('hex');
      const result = verifyTrustedInventory(root, [
        { path: 'a.txt', sha256: digest },
        { path: 'a.txt', sha256: digest },
      ]);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'duplicate_path');
      assert.deepEqual(result.matched, ['a.txt']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a symlinked entry is refused even when its target has the right bytes', () => {
    const root = emptyRoot();
    try {
        writeFileSync(path.join(root, 'real.txt'), 'payload');
      symlinkSync('real.txt', path.join(root, 'link.txt'));
      const digest = createHash('sha256').update('payload').digest('hex');
      const result = verifyTrustedInventory(root, [{ path: 'link.txt', sha256: digest }]);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'symlink');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a symlinked intermediate directory is refused, not followed', () => {
    const root = emptyRoot();
    try {
        mkdirSync(path.join(root, 'real-dir'));
      writeFileSync(path.join(root, 'real-dir/file.txt'), 'payload');
      symlinkSync('real-dir', path.join(root, 'linked-dir'));
      const digest = createHash('sha256').update('payload').digest('hex');

      assert.equal(verifyTrustedInventory(root, [{ path: 'real-dir/file.txt', sha256: digest }]).verified, true);
      const viaLink = verifyTrustedInventory(root, [{ path: 'linked-dir/file.txt', sha256: digest }]);
      assert.equal(viaLink.verified, false);
      assert.equal(viaLink.observations[0].problem, 'symlink_in_path');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a symlink pointing OUTSIDE the root is refused, not followed', () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'inv-outside-'));
    const root = emptyRoot();
    try {
        writeFileSync(path.join(outside, 'secret.txt'), 'outside-bytes');
      symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
      const digest = createHash('sha256').update('outside-bytes').digest('hex');
      const result = verifyTrustedInventory(root, [{ path: 'escape.txt', sha256: digest }]);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'symlink',
        'a symlink out of the root must be refused before its bytes are read');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a directory declared as a file is refused', () => {
    const root = emptyRoot();
    try {
      mkdirSync(path.join(root, 'a-dir'));
      const result = verifyTrustedInventory(root, [{ path: 'a-dir', sha256: 'a'.repeat(64) }]);
      assert.equal(result.observations[0].problem, 'not_regular_file');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('root-level usage errors throw rather than observe', () => {
  test('a relative, missing or non-directory root is a usage error', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'inv-root-'));
    try {
      const entry = [{ path: 'a.txt', sha256: 'a'.repeat(64) }];
      assert.throws(() => verifyTrustedInventory('relative/root', entry),
        (e) => e instanceof InventoryUsageError && e.code === 'root_not_absolute');
      assert.throws(() => verifyTrustedInventory(path.join(root, 'nope'), entry),
        (e) => e.code === 'root_missing');
      writeFileSync(path.join(root, 'file'), 'x');
      assert.throws(() => verifyTrustedInventory(path.join(root, 'file'), entry),
        (e) => e.code === 'root_not_directory');
      assert.throws(() => verifyTrustedInventory(root, []),
        (e) => e.code === 'empty_inventory');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('what a pre/post pair does and does not prove', () => {
  test('two observations detect a change between them, but bound no window', () => {
    const root = materialiseTrustedRoot();
    try {
      const target = path.join(root, 'fixtures/account/scenario.ts');
      const original = readFileSync(target);

      const before = verifyTrustedInventory(root, INVENTORY);
      writeFileSync(target, Buffer.concat([original, Buffer.from('// tampered\n')]));
      const after = verifyTrustedInventory(root, INVENTORY);

      assert.equal(before.verified, true);
      assert.equal(after.verified, false);
      assert.equal(after.observations[0].problem, 'digest_mismatch');
      // Recorded explicitly: this pair proves the bytes differed BETWEEN the two
      // observations. It is not a lock, and a change that appeared and was
      // reverted inside either window would be invisible to both. Immutable or
      // read-only storage supplies that boundary later; this helper does not.
      writeFileSync(target, original);
      assert.equal(verifyTrustedInventory(root, INVENTORY).verified, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
