// I1 regressions: the leaf open must actually refuse a swap between the stat
// and the open, and must not be blockable by a swapped-in FIFO.
//
// These patch the builtin fs and therefore run in their own file. Only the one
// exact canonical entry path is intercepted; no unrelated path and no
// participant file is touched, and every fixture lives in a fresh scratch dir.
//
// The barrier assertions are load-bearing: a test whose canonical path never
// matched would pass while proving nothing, so each race test asserts that the
// barrier actually ran before asserting the outcome.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyTrustedInventory } from './trusted-inventory.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BYTES = Buffer.from('controlled entry bytes\n');
const DIGEST = createHash('sha256').update(BYTES).digest('hex');

/** realpath the scratch root: on macOS /var is a symlink to /private/var, and
 *  an un-canonicalised root makes the interception barrier miss every path. */
function scratch(prefix) {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

/**
 * Intercept exactly one canonical path in fs.openSync, run `onOpen` once, then
 * delegate to the real implementation with the original flags.
 * @returns {{flags: number|null, ran: boolean}}
 */
function withOpenBarrier(targetPath, onOpen, body) {
  const seen = { flags: null, ran: false };
  const original = fs.openSync;
  fs.openSync = function patched(p, flags, ...rest) {
    if (String(p) === targetPath && !seen.ran) {
      seen.ran = true;
      seen.flags = flags;
      onOpen();
    }
    return original.call(fs, p, flags, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return { seen, result: body() };
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
  }
}

describe('I1: the leaf open refuses a swap made after the stat', () => {
  test('a SAME-ROOT symlink swapped in before the open is refused', () => {
    const root = scratch('inv-race-');
    try {
      // Same-root on purpose: an outside-root target would be caught by the
      // later escape check, which would hide whether the open itself refused.
      writeFileSync(path.join(root, 'entry.txt'), BYTES);
      writeFileSync(path.join(root, 'target.txt'), BYTES);
      const entry = path.join(root, 'entry.txt');

      const { seen, result } = withOpenBarrier(entry, () => {
        renameSync(entry, path.join(root, 'original.txt'));
        symlinkSync(path.join(root, 'target.txt'), entry);
      }, () => verifyTrustedInventory(root, [{ path: 'entry.txt', sha256: DIGEST }]));

      // Prove the barrier actually ran and that real flags were used.
      assert.equal(seen.ran, true, 'the interception barrier never matched the canonical path');
      assert.notEqual(seen.flags, null);
      assert.ok((seen.flags & fs.constants.O_NOFOLLOW) !== 0,
        `open flags ${seen.flags} must include O_NOFOLLOW (${fs.constants.O_NOFOLLOW})`);
      assert.equal(lstatSync(entry).isSymbolicLink(), true, 'the swap must have happened');

      // The target holds identical bytes, so following it would have "verified".
      assert.equal(result.verified, false, 'a followed symlink must not verify');
      assert.equal(result.observations.length, 1);
      assert.equal(result.observations[0].problem, 'symlink');
      assert.deepEqual(result.matched, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('an unchanged regular file still verifies with the same barrier installed', () => {
    const root = scratch('inv-race-ok-');
    try {
      writeFileSync(path.join(root, 'entry.txt'), BYTES);
      const entry = path.join(root, 'entry.txt');
      // Barrier runs, observes the flags, and changes nothing.
      const { seen, result } = withOpenBarrier(entry, () => {},
        () => verifyTrustedInventory(root, [{ path: 'entry.txt', sha256: DIGEST }]));
      assert.equal(seen.ran, true, 'the barrier must run here too, or this control is vacuous');
      assert.ok((seen.flags & fs.constants.O_NOFOLLOW) !== 0);
      assert.equal(result.verified, true);
      assert.deepEqual(result.matched, ['entry.txt']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a swap to a DIFFERENT-content regular file is caught as a digest mismatch', () => {
    const root = scratch('inv-race-content-');
    try {
      writeFileSync(path.join(root, 'entry.txt'), BYTES);
      const entry = path.join(root, 'entry.txt');
      const { seen, result } = withOpenBarrier(entry, () => {
        writeFileSync(entry, Buffer.from('different bytes\n'));
      }, () => verifyTrustedInventory(root, [{ path: 'entry.txt', sha256: DIGEST }]));
      assert.equal(seen.ran, true);
      assert.equal(result.verified, false);
      assert.equal(result.observations[0].problem, 'digest_mismatch');
      // The bytes hashed come from the descriptor, so the mismatch is real.
      assert.notEqual(result.observations[0].actual, null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the static leaf-symlink and intermediate-symlink refusals still hold', () => {
    const root = scratch('inv-static-');
    try {
      writeFileSync(path.join(root, 'real.txt'), BYTES);
      symlinkSync('real.txt', path.join(root, 'leaf-link.txt'));
      mkdirSync(path.join(root, 'real-dir'));
      writeFileSync(path.join(root, 'real-dir/file.txt'), BYTES);
      symlinkSync('real-dir', path.join(root, 'linked-dir'));

      assert.equal(
        verifyTrustedInventory(root, [{ path: 'leaf-link.txt', sha256: DIGEST }]).observations[0].problem,
        'symlink');
      assert.equal(
        verifyTrustedInventory(root, [{ path: 'linked-dir/file.txt', sha256: DIGEST }]).observations[0].problem,
        'symlink_in_path');
      assert.equal(verifyTrustedInventory(root, [{ path: 'real-dir/file.txt', sha256: DIGEST }]).verified, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('I1b: a swapped-in FIFO cannot block the verification', () => {
  test('the open flags include O_NONBLOCK, and a FIFO swap is refused not hung', () => {
    // Proven in a BOUNDED child process. A FIFO opened without O_NONBLOCK and
    // with no writer blocks forever, so this must never run unbounded here.
    const script = `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'inv-fifo-')));
const bytes = Buffer.from(${JSON.stringify(BYTES.toString())});
writeFileSync(path.join(root, 'entry.txt'), bytes);
const entry = path.join(root, 'entry.txt');
let ran = false, flags = null;
const original = fs.openSync;
fs.openSync = function patched(p, f, ...rest) {
  if (String(p) === entry && !ran) {
    ran = true; flags = f;
    renameSync(entry, path.join(root, 'moved.txt'));
    execFileSync('mkfifo', [entry]);
  }
  return original.call(fs, p, f, ...rest);
};
syncBuiltinESMExports();
const { verifyTrustedInventory } = await import(${JSON.stringify(path.join(HERE, 'trusted-inventory.ts'))});
const result = verifyTrustedInventory(root, [{ path: 'entry.txt', sha256: ${JSON.stringify(DIGEST)} }]);
fs.openSync = original; syncBuiltinESMExports();
console.log(JSON.stringify({ ran, flags,
  nonblock: (flags & fs.constants.O_NONBLOCK) !== 0,
  verified: result.verified, problem: result.observations[0]?.problem ?? null }));
`;
    const dir = scratch('inv-fifo-host-');
    try {
      const file = path.join(dir, 'probe.mjs');
      writeFileSync(file, script);
      const child = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 15_000 });
      assert.notEqual(child.signal, 'SIGTERM', 'the probe must not have to be killed for hanging');
      assert.equal(child.status, 0, `probe failed: ${child.stderr?.slice(0, 400)}`);
      const observed = JSON.parse(child.stdout.trim().split('\n').pop());

      assert.equal(observed.ran, true, 'the FIFO barrier never matched the canonical path');
      assert.equal(observed.nonblock, true,
        `open flags ${observed.flags} must include O_NONBLOCK, or a swapped-in FIFO blocks forever`);
      assert.equal(observed.verified, false);
      assert.equal(observed.problem, 'not_regular_file',
        'the descriptor, not the earlier lstat, must decide');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('mkfifo is available, so the bounded probe above was meaningful', () => {
    // Guards against the probe silently degrading into a no-op on a host
    // without mkfifo.
    const dir = scratch('inv-fifo-check-');
    try {
      execFileSync('mkfifo', [path.join(dir, 'f')]);
      assert.equal(lstatSync(path.join(dir, 'f')).isFIFO(), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
