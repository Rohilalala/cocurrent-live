// What the room's starting commit already holds is not part of a save, whatever it is: a picture,
// a large file, a link, a submodule or a Git LFS pointer that nobody touched.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildSnapshot, captureOverlay, leftOutOf, readAhead } from '../lib/capture.mjs';

const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
const LARGE = 'x'.repeat(2 * 1024 * 1024);
const LFS_SMALL = Buffer.from('small asset\0bytes');
const LFS_LARGE = Buffer.alloc(3 * 1024 * 1024);
const pointer = (bytes) => 'version https://git-lfs.github.com/spec/v1\n'
  + `oid sha256:${createHash('sha256').update(bytes).digest('hex')}\nsize ${bytes.length}\n`;
const IDS = { projectId: 'proj.t', sessionId: 'pt.t', epochId: 'epoch.1', sequence: 1, specRevision: 1, intentRevision: 1 };

async function withRepo(run) {
  const root = mkdtempSync(path.join(tmpdir(), 'cc-unchanged-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
    .toString().trim();
  const put = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  try {
    git('init', '-q', '-b', 'main');
    put('src/a.ts', 'export const a = 1;\n');
    put('assets/logo.png', PICTURE);
    put('assets/data.csv', LARGE);
    put('assets/small.bin', pointer(LFS_SMALL));
    put('assets/large.bin', pointer(LFS_LARGE));
    symlinkSync('a.ts', path.join(root, 'src/link.ts'));
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},vendor/mod`);
    git('commit', '-q', '-m', 'two');
    mkdirSync(path.join(root, 'vendor/mod'), { recursive: true });
    // As `git lfs` leaves them: the real content where the commit holds a pointer.
    put('assets/small.bin', LFS_SMALL);
    put('assets/large.bin', LFS_LARGE);
    await run({ root, git, put, baseCommit: git('rev-parse', 'HEAD') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const listed = (overlay) => overlay.unsupported.map((u) => `${u.path} ${u.reason}`);

describe('a file the starting commit holds is not part of the save', () => {
  test('untouched pictures, large files, links, submodules and LFS files are neither sent nor listed', async () => {
    await withRepo(({ root, put, baseCommit }) => {
      put('src/a.ts', 'export const a = 2;\n');
      const overlay = captureOverlay({ root, baseCommit });
      assert.deepEqual(listed(overlay), []);
      assert.deepEqual(overlay.refusals, []);
      assert.deepEqual(overlay.files.map((f) => f.path), ['src/a.ts']);
      assert.equal(overlay.eligible, true);
      buildSnapshot({ ...IDS, overlay });
    });
  });

  test('a changed one is still left out and named', async () => {
    await withRepo(({ root, put, baseCommit }) => {
      put('assets/logo.png', Buffer.concat([PICTURE, PICTURE]));
      put('assets/data.csv', `${LARGE}y`);
      put('assets/small.bin', Buffer.from('other asset\0bytes'));
      put('assets/large.bin', Buffer.alloc(LFS_LARGE.length, 1));
      unlinkSync(path.join(root, 'src/link.ts'));
      symlinkSync('other.ts', path.join(root, 'src/link.ts'));
      assert.deepEqual(listed(captureOverlay({ root, baseCommit })), [
        'assets/data.csv file_too_large', 'assets/large.bin file_too_large', 'assets/logo.png binary',
        'assets/small.bin binary', 'src/link.ts baseline_symlink',
      ]);
    });
  });

  test('a large file is "binary" when making it smaller would not get it sent', async () => {
    await withRepo(({ root, put, baseCommit }) => {
      put('assets/film.mov', Buffer.alloc(2 * 1024 * 1024));
      assert.deepEqual(listed(captureOverlay({ root, baseCommit })), ['assets/film.mov binary']);
    });
  });

  test('a picture that a merge brought in is changed against the starting commit', async () => {
    await withRepo(({ root, git, put, baseCommit }) => {
      git('checkout', '-q', '-b', 'upstream');
      put('assets/logo.png', Buffer.concat([PICTURE, PICTURE]));
      git('commit', '-q', '-m', 'new logo', 'assets/logo.png');
      git('checkout', '-q', 'main');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'upstream');
      assert.deepEqual(listed(captureOverlay({ root, baseCommit })), ['assets/logo.png binary']);
    });
  });
});

/** Long enough that a file written before is no longer too fresh to remember. */
const settle = () => new Promise((r) => setTimeout(r, 2100));

/** The paths opened while `run` reads. */
function opened(run) {
  const real = fs.openSync;
  const paths = [];
  fs.openSync = (file, ...rest) => { paths.push(String(file)); return real(file, ...rest); };
  syncBuiltinESMExports();
  try {
    return { result: run(), paths };
  } finally {
    fs.openSync = real;
    syncBuiltinESMExports();
  }
}

describe('a file that has not been touched is not read again', () => {
  test('the next save reads only what changed; a rewrite that keeps size and time is still seen', async () => {
    await withRepo(async ({ root, baseCommit }) => {
      await settle();
      captureOverlay({ root, baseCommit });
      const again = opened(() => captureOverlay({ root, baseCommit }));
      assert.deepEqual(again.paths, []);
      assert.deepEqual(listed(again.result), []);

      const file = path.join(root, 'assets/data.csv');
      const before = fs.statSync(file);
      writeFileSync(file, `${LARGE.slice(1)}y`);
      fs.utimesSync(file, before.atime, before.mtime);
      assert.deepEqual(listed(captureOverlay({ root, baseCommit })), ['assets/data.csv file_too_large']);
    });
  });

  test('the first reading lets other work run between pieces, and the capture then reads nothing', async () => {
    await withRepo(async ({ root, git, put }) => {
      put('assets/film.bin', Buffer.alloc(64 * 1024 * 1024));
      git('add', 'assets/film.bin');
      git('commit', '-q', '-m', 'a film');
      const baseCommit = git('rev-parse', 'HEAD');
      await settle();
      let turns = 0;
      let reading = true;
      const count = () => { turns += 1; if (reading) setImmediate(count); };
      setImmediate(count);
      await readAhead({ root, baseCommit });
      reading = false;
      assert.ok(turns >= 2, `other work ran ${turns} times`);
      assert.deepEqual(opened(() => captureOverlay({ root, baseCommit })).paths, []);
    });
  });
});

const partOf = (unsupported, refusals = []) => ({ unsupported, refusals });

describe('what a save can go without', () => {
  test('binary, large, credential and unreadable files are named, without their content', () => {
    assert.deepEqual(leftOutOf(partOf(
      [{ path: 'b', reason: 'credential_content', signature: 'github', line: 1 }],
      [{ path: 'a', reason: 'permission_denied' }])),
    { unsupported: [{ path: 'a', reason: 'unreadable' }, { path: 'b', reason: 'credential_content' }] });
    assert.deepEqual(leftOutOf(partOf([])), {});
  });
  test('nothing may be sent while something else leaves the rest unknown', () => {
    assert.equal(leftOutOf(partOf([], [{ path: 'a', reason: 'changed_during_capture' }])), null);
    assert.equal(leftOutOf(partOf([], [{ path: 'src', reason: 'ancestor_symlink' }])), null);
  });
  test('at most 1000 are named, a credential first, and the rest counted', () => {
    const many = Array.from({ length: 1005 }, (_, i) => ({ path: `a${String(i).padStart(4, '0')}`, reason: 'binary' }));
    const left = leftOutOf(partOf([...many, { path: 'zzz', reason: 'credential_content' }]));
    assert.equal(left.unsupported.length, 1000);
    assert.equal(left.unsupportedMore, 6);
    assert.equal(left.unsupported.at(-1).path, 'zzz');
  });
});

const sentOf = (overlay) => [...overlay.files, ...overlay.unsupported].map((e) => e.path).toSorted();

describe('generated folders a project forgot to ignore', () => {
  test('what is certainly generated is not part of the save; bin, vendor and an unmarked target are', async () => {
    await withRepo(({ root, put, baseCommit }) => {
      const generated = ['pkg/__pycache__/a.cpython-312.pyc', '.venv/lib/site.py', '.gradle/8.5/state.bin',
        '.pytest_cache/v/lastfailed', '.mypy_cache/x.json', '.ruff_cache/x', '.tox/py/log.txt',
        'env/venv/bin/activate', 'rust/target/debug/app.d', 'net/obj/Debug/App.g.cs'];
      for (const file of generated) put(file, 'x\n');
      put('env/venv/pyvenv.cfg', 'home = /usr\n');
      put('rust/target/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
      put('net/obj/project.assets.json', '{}\n');
      const source = ['bin/run', 'build/plan.md', 'src/target/aim.ts', 'vendor/lib.go', 'web/obj/model.ts', '__pycache__'];
      for (const file of source) put(file, 'x\n');
      const overlay = captureOverlay({ root, baseCommit });
      assert.deepEqual(sentOf(overlay), source.toSorted());
    });
  });
  test('a file of such a folder that Git tracks is captured like any other', async () => {
    await withRepo(({ root, git, put, baseCommit }) => {
      put('.gradle/keep.gradle', 'x\n');
      git('add', '.gradle/keep.gradle');
      assert.deepEqual(sentOf(captureOverlay({ root, baseCommit })), ['.gradle/keep.gradle']);
    });
  });
});
