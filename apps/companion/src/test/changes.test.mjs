// Whose change is it: a saved path is the person's own only if it differs from what they started
// from (their merge-base with origin) AND from origin now. Real repositories, real git.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { captureOverlay } from '../../proof/lib/capture.mjs';
import { ownChanges } from '../changes.mjs';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc-changes-')));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
  cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
}).trim();
const write = (repo, file, text) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};
const commit = (repo, file, text) => {
  write(repo, file, text);
  git(repo, 'add', file);
  git(repo, 'commit', '-qm', `change ${file}`);
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

let n = 0;
/** An origin, and a clone made now: `base` is the room's starting commit. */
function team() {
  const origin = path.join(root, `origin${++n}`);
  mkdirSync(origin);
  git(origin, 'init', '-q', '--initial-branch=main');
  for (const f of ['a', 'b', 'c', 'd', 'e', 'mine']) commit(origin, `src/${f}.ts`, `${f} 0\n`);
  const base = git(origin, 'rev-parse', 'HEAD');
  const clone = (name) => {
    const at = path.join(root, `${name}${n}`);
    git(root, 'clone', '-q', origin, at);
    return at;
  };
  return { origin, base, clone };
}
const changes = (repo, base) => ownChanges({ worktree: repo, baseCommit: base, files: captureOverlay({ root: repo, baseCommit: base }).files });
const paths = (result) => result.files.filter((f) => !f.context).map((f) => f.path);

test('someone who pulled: what others changed is not theirs, their own edit is', () => {
  const { origin, base, clone } = team();
  for (const f of ['a', 'b', 'c', 'd', 'e']) commit(origin, `src/${f}.ts`, `${f} 1\n`);
  const a = clone('ahead');
  write(a, 'src/mine.ts', 'mine by a\n');
  const own = changes(a, base);
  assert.deepEqual(paths(own), ['src/mine.ts']);
  assert.equal(own.files[0].start, sha('mine 0\n'));
  assert.equal(own.blobs.get(sha('mine 0\n')).toString(), 'mine 0\n');
});

test('someone five commits behind: only what they edited, from their own start', () => {
  const { origin, base, clone } = team();
  const b = clone('behind');
  for (const f of ['a', 'b', 'c', 'd', 'e']) commit(origin, `src/${f}.ts`, `${f} 1\n`);
  git(b, 'fetch', '-q');
  write(b, 'src/a.ts', 'a by b\n');
  const own = changes(b, base);
  assert.deepEqual(own.files, [{ path: 'src/a.ts', start: sha('a 0\n') }]);
});

test('a rebase in the middle: their start moves, the pulled files are not theirs', () => {
  const { origin, base, clone } = team();
  const b = clone('rebase');
  commit(b, 'src/mine.ts', 'mine by b\n');
  commit(origin, 'src/a.ts', 'a 1\n');
  assert.deepEqual(paths(changes(b, base)), ['src/mine.ts']);
  git(b, 'fetch', '-q');
  git(b, 'rebase', '-q', 'origin/main');
  const own = changes(b, base);
  assert.deepEqual(paths(own), ['src/mine.ts']);
  assert.equal(own.files[0].start, sha('mine 0\n'));
});

test('local commits not pushed are their work', () => {
  const { base, clone } = team();
  const b = clone('local');
  commit(b, 'src/a.ts', 'a committed by b\n');
  commit(b, 'src/new.ts', 'new\n');
  const own = changes(b, base);
  assert.deepEqual(own.files, [{ path: 'src/a.ts', start: sha('a 0\n') }, { path: 'src/new.ts', start: null }]);
});

test('a file taken over from origin without merging is not theirs', () => {
  const { origin, base, clone } = team();
  const b = clone('landed');
  commit(origin, 'src/a.ts', 'a 1\n');
  git(b, 'fetch', '-q');
  git(b, 'checkout', 'origin/main', '--', 'src/a.ts');
  write(b, 'src/b.ts', 'b by b\n');
  assert.deepEqual(paths(changes(b, base)), ['src/b.ts']);
});

test('no origin at all: what differs from the room\'s starting commit is theirs', () => {
  const repo = path.join(root, 'alone');
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  commit(repo, 'src/a.ts', 'a 0\n');
  const base = git(repo, 'rev-parse', 'HEAD');
  commit(repo, 'src/a.ts', 'a committed\n');
  write(repo, 'src/b.ts', 'untracked\n');
  assert.deepEqual(changes(repo, base).files, [{ path: 'src/a.ts', start: sha('a 0\n') }, { path: 'src/b.ts', start: null }]);
});

test('a deletion is theirs; a Go change brings its go.mod along; a credential in a start is not sent', () => {
  const repo = path.join(root, 'go');
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  const token = `ghp_${sha('changes test').slice(0, 36)}`;
  commit(repo, 'go.mod', 'module ex\n');
  commit(repo, 'u/u.go', 'package u\n');
  commit(repo, 'old.ts', 'old\n');
  commit(repo, 'config.ts', `export const t = "${token}";\n`);
  const base = git(repo, 'rev-parse', 'HEAD');
  write(repo, 'u/u.go', 'package u\n\nfunc F() {}\n');
  rmSync(path.join(repo, 'old.ts'));
  write(repo, 'config.ts', 'export const t = process.env.T;\n');
  const own = changes(repo, base);
  assert.deepEqual(own.files.map((f) => [f.path, f.context === true]), [['config.ts', false], ['old.ts', false], ['u/u.go', false], ['go.mod', true]]);
  assert.equal(own.blobs.has(own.files[0].start), false);
  assert.equal(own.blobs.get(own.files[1].start).toString(), readFileSync(path.join(repo, 'go.mod'), 'utf8') && 'old\n');
});
