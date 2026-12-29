// What the room's starting commit already holds is not part of a save, whatever it is: a picture,
// a large file, a link, a submodule or a Git LFS pointer that nobody touched.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildSnapshot, captureOverlay } from '../lib/capture.mjs';

const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
const LARGE = 'x'.repeat(2 * 1024 * 1024);
const LFS_SMALL = Buffer.from('small asset\0bytes');
const LFS_LARGE = Buffer.alloc(3 * 1024 * 1024);
const pointer = (bytes) => 'version https://git-lfs.github.com/spec/v1\n'
  + `oid sha256:${createHash('sha256').update(bytes).digest('hex')}\nsize ${bytes.length}\n`;
const IDS = { projectId: 'proj.t', sessionId: 'pt.t', epochId: 'epoch.1', sequence: 1, specRevision: 1, intentRevision: 1 };

function withRepo(run) {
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
    run({ root, git, put, baseCommit: git('rev-parse', 'HEAD') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const listed = (overlay) => overlay.unsupported.map((u) => `${u.path} ${u.reason}`);

describe('a file the starting commit holds is not part of the save', () => {
  test('untouched pictures, large files, links, submodules and LFS files are neither sent nor listed', () => {
    withRepo(({ root, put, baseCommit }) => {
      put('src/a.ts', 'export const a = 2;\n');
      const overlay = captureOverlay({ root, baseCommit });
      assert.deepEqual(listed(overlay), []);
      assert.deepEqual(overlay.refusals, []);
      assert.deepEqual(overlay.files.map((f) => f.path), ['src/a.ts']);
      assert.equal(overlay.eligible, true);
      buildSnapshot({ ...IDS, overlay });
    });
  });

  test('a changed one is still left out and named', () => {
    withRepo(({ root, put, baseCommit }) => {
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

  test('a picture that a merge brought in is changed against the starting commit', () => {
    withRepo(({ root, git, put, baseCommit }) => {
      git('checkout', '-q', '-b', 'upstream');
      put('assets/logo.png', Buffer.concat([PICTURE, PICTURE]));
      git('commit', '-q', '-m', 'new logo', 'assets/logo.png');
      git('checkout', '-q', 'main');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'upstream');
      assert.deepEqual(listed(captureOverlay({ root, baseCommit })), ['assets/logo.png binary']);
    });
  });
});
