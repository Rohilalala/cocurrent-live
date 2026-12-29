// A capture runs nothing a repository configures. A submodule has a configuration of its own, so
// Git is never asked to look inside one: only which commit it has checked out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { captureOverlay } from '../lib/capture.mjs';

test('no program a submodule or the repository configures runs, in any state of the submodule', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'cc-submodule-'));
  const root = path.join(scratch, 'repo');
  const sub = path.join(root, 'vendor/mod');
  const env = { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  /** A program that leaves a file behind when anything runs it. */
  const marker = (name) => {
    const program = path.join(scratch, `${name}.sh`);
    writeFileSync(program, `#!/bin/sh\ntouch '${path.join(scratch, `ran-${name}`)}'\ncat\n`);
    chmodSync(program, 0o755);
    return program;
  };
  const ran = () => ['sub-fsmonitor', 'sub-clean', 'root-fsmonitor']
    .filter((name) => existsSync(path.join(scratch, `ran-${name}`)));
  try {
    mkdirSync(sub, { recursive: true });
    git(sub, 'init', '-q');
    writeFileSync(path.join(sub, 'lib.c'), 'one\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-q', '-m', 'one');
    const committed = git(sub, 'rev-parse', 'HEAD');
    git(root, 'init', '-q');
    writeFileSync(path.join(root, 'a.txt'), 'a\n');
    git(root, 'add', 'a.txt');
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${committed},vendor/mod`);
    git(root, 'commit', '-q', '-m', 'base');
    const baseCommit = git(root, 'rev-parse', 'HEAD');
    git(sub, 'config', 'core.fsmonitor', marker('sub-fsmonitor'));
    git(sub, 'config', 'filter.mark.clean', marker('sub-clean'));
    mkdirSync(path.join(sub, '.git/info'), { recursive: true });
    writeFileSync(path.join(sub, '.git/info/attributes'), '* filter=mark\n');
    git(root, 'config', 'core.fsmonitor', marker('root-fsmonitor'));
    git(root, 'config', 'core.untrackedCache', 'true');
    writeFileSync(path.join(sub, 'lib.c'), 'two\n'); // edited, same size, same commit

    const listed = () => captureOverlay({ root, baseCommit }).unsupported.map((u) => `${u.path} ${u.reason}`);
    assert.deepEqual(listed(), [], 'edits inside, at the committed commit, belong to that repository');
    assert.deepEqual(ran(), []);

    const tree = git(sub, 'rev-parse', 'HEAD^{tree}');
    const other = git(sub, 'commit-tree', tree, '-p', committed, '-m', 'two');
    git(sub, 'update-ref', 'HEAD', other);
    assert.deepEqual(listed(), ['vendor/mod submodule']);
    assert.deepEqual(ran(), []);

    rmSync(sub, { recursive: true, force: true });
    assert.deepEqual(listed(), [], 'no folder: nothing checked out');
    mkdirSync(sub);
    assert.deepEqual(listed(), [], 'an empty folder: nothing checked out');
    // A merge moved the committed pointer while nothing is checked out: that is still a change.
    git(root, '-c', 'core.fsmonitor=false', 'update-index', '--cacheinfo', `160000,${other},vendor/mod`);
    assert.deepEqual(listed(), ['vendor/mod submodule']);
    assert.deepEqual(ran(), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
