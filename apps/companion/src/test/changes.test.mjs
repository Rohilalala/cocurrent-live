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

/** Who works in each repository; commits and `user.email` both say so. */
const who = new Map();
const as = (repo, name) => {
  who.set(repo, name);
  git(repo, 'config', 'user.email', `${name}@localhost`);
  git(repo, 'config', 'user.name', name);
};
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: who.get(cwd) ?? 'origin', GIT_AUTHOR_EMAIL: `${who.get(cwd) ?? 'origin'}@localhost`, GIT_COMMITTER_NAME: who.get(cwd) ?? 'origin', GIT_COMMITTER_EMAIL: `${who.get(cwd) ?? 'origin'}@localhost`, ...(dated && { GIT_COMMITTER_DATE: dated }) },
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
/** A committer date for the commits made while it is set. */
let dated;
/** An origin, and a clone made now: `base` is the room's starting commit. */
function team() {
  const origin = path.join(root, `origin${++n}`);
  mkdirSync(origin);
  git(origin, 'init', '-q', '--initial-branch=main');
  for (const f of ['a', 'b', 'c', 'd', 'e', 'mine']) commit(origin, `src/${f}.ts`, `${f} 0\n`);
  const base = git(origin, 'rev-parse', 'HEAD');
  const clone = (name) => {
    const at = path.join(root, `${name}${n}`);
    git(root, 'clone', '-q', '--no-local', origin, at);
    as(at, name);
    return at;
  };
  return { origin, base, clone };
}
/** What the companion would tell: the capture's entries, and the saved bytes it captured. */
const changes = (repo, base, cache) => {
  const bytes = new Map();
  const { files } = captureOverlay({ root: repo, baseCommit: base, onBytes: (e) => bytes.set(e.path, e.bytes) });
  return ownChanges({ worktree: repo, baseCommit: base, files, read: async (f) => bytes.get(f.path), cache });
};
const starts = (own) => own.files.map(({ path: at, start }) => ({ path: at, start }));
const paths = async (result) => (await result).files.filter((f) => !f.context).map((f) => f.path);

test('someone who pulled: what others changed is not theirs, their own edit is', async () => {
  const { origin, base, clone } = team();
  for (const f of ['a', 'b', 'c', 'd', 'e']) commit(origin, `src/${f}.ts`, `${f} 1\n`);
  const a = clone('ahead');
  write(a, 'src/mine.ts', 'mine by a\n');
  const own = await changes(a, base);
  assert.deepEqual(await paths(own), ['src/mine.ts']);
  assert.equal(own.files[0].start, sha('mine 0\n'));
  assert.equal(own.blobs.get(sha('mine 0\n')).toString(), 'mine 0\n');
});

test('someone five commits behind: only what they edited, from their own start', async () => {
  const { origin, base, clone } = team();
  const b = clone('behind');
  for (const f of ['a', 'b', 'c', 'd', 'e']) commit(origin, `src/${f}.ts`, `${f} 1\n`);
  git(b, 'fetch', '-q');
  write(b, 'src/a.ts', 'a by b\n');
  const own = await changes(b, base);
  assert.deepEqual(starts(own), [{ path: 'src/a.ts', start: sha('a 0\n') }]);
});

test('a rebase in the middle: their start moves, the pulled files are not theirs', async () => {
  const { origin, base, clone } = team();
  const b = clone('rebase');
  commit(b, 'src/mine.ts', 'mine by b\n');
  commit(origin, 'src/a.ts', 'a 1\n');
  assert.deepEqual(await paths(changes(b, base)), ['src/mine.ts']);
  git(b, 'fetch', '-q');
  git(b, 'rebase', '-q', 'origin/main');
  const own = await changes(b, base);
  assert.deepEqual(await paths(own), ['src/mine.ts']);
  assert.equal(own.files[0].start, sha('mine 0\n'));
});

test('local commits not pushed are their work', async () => {
  const { base, clone } = team();
  const b = clone('local');
  commit(b, 'src/a.ts', 'a committed by b\n');
  commit(b, 'src/new.ts', 'new\n');
  const own = await changes(b, base);
  assert.deepEqual(starts(own), [{ path: 'src/a.ts', start: sha('a 0\n') }, { path: 'src/new.ts', start: null }]);
});

test('a file taken over from origin without merging is not theirs', async () => {
  const { origin, base, clone } = team();
  const b = clone('landed');
  commit(origin, 'src/a.ts', 'a 1\n');
  git(b, 'fetch', '-q');
  git(b, 'checkout', 'origin/main', '--', 'src/a.ts');
  write(b, 'src/b.ts', 'b by b\n');
  assert.deepEqual(await paths(changes(b, base)), ['src/b.ts']);
});

test('no origin at all: what differs from the room\'s starting commit is theirs', async () => {
  const repo = path.join(root, 'alone');
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  as(repo, 'solo');
  commit(repo, 'src/a.ts', 'a 0\n');
  const base = git(repo, 'rev-parse', 'HEAD');
  commit(repo, 'src/a.ts', 'a committed\n');
  write(repo, 'src/b.ts', 'untracked\n');
  assert.deepEqual(starts(await changes(repo, base)), [{ path: 'src/a.ts', start: sha('a 0\n') }, { path: 'src/b.ts', start: null }]);
});

test('a deletion is theirs; a Go change brings its go.mod along; a credential in a start is not sent', async () => {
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
  const own = await changes(repo, base);
  assert.deepEqual(own.files.map((f) => [f.path, f.context === true]), [['config.ts', false], ['old.ts', false], ['u/u.go', false], ['go.mod', true]]);
  assert.equal(own.blobs.has(own.files[0].start), false);
  assert.equal(own.blobs.get(own.files[1].start).toString(), readFileSync(path.join(repo, 'go.mod'), 'utf8') && 'old\n');
});

/** origin has `develop`, where the team integrates, ahead of its default `main`. */
function integrating() {
  const t = team();
  git(t.origin, 'checkout', '-q', '-b', 'develop');
  commit(t.origin, 'src/a.ts', 'a by a colleague\n');
  git(t.origin, 'checkout', '-q', 'main');
  const clone = (name, branch = 'develop') => {
    const at = t.clone(name);
    git(at, 'checkout', '-q', branch);
    return at;
  };
  const onDevelop = (file, text) => {
    git(t.origin, 'checkout', '-q', 'develop');
    commit(t.origin, file, text);
    git(t.origin, 'checkout', '-q', 'main');
  };
  return { ...t, clone, onDevelop };
}

test('a clone on develop with nothing edited has no change of its own', async () => {
  const t = integrating();
  assert.deepEqual(await paths(changes(t.clone('fresh'), t.base)), []);
});

test('two people at different develop tips have nothing of each other\'s', async () => {
  const t = integrating();
  const early = t.clone('early');
  t.onDevelop('src/b.ts', 'b by a colleague\n');
  const late = t.clone('late');
  git(early, 'fetch', '-q');
  write(early, 'src/mine.ts', 'mine\n');
  assert.deepEqual(await paths(changes(early, t.base)), ['src/mine.ts']);
  assert.deepEqual(await paths(changes(late, t.base)), []);
});

test('my commit that landed in develop weeks ago is not my change, though the default is main', async () => {
  const t = integrating();
  const me = t.clone('me');
  commit(me, 'src/b.ts', 'b by me\n');
  git(me, 'push', '-q', 'origin', 'develop');
  t.onDevelop('src/c.ts', 'c later\n');
  git(me, 'pull', '-q', '--ff-only');
  assert.deepEqual(await paths(changes(me, t.base)), []);
});

test('reviewing a teammate\'s pushed branch makes nothing mine', async () => {
  const t = integrating();
  const mate = t.clone('mate');
  git(mate, 'checkout', '-q', '-b', 'theirs');
  commit(mate, 'src/b.ts', 'b by mate\n');
  git(mate, 'push', '-q', 'origin', 'theirs');
  const me = t.clone('me');
  git(me, 'checkout', '-q', 'theirs');
  assert.deepEqual(await paths(changes(me, t.base)), []);
});

test('my pushed feature branch is still my work, also with develop merged into it or rebased onto it', async () => {
  for (const how of ['merge', 'rebase']) {
    const t = integrating();
    const me = t.clone(`me-${how}`);
    git(me, 'checkout', '-q', '-b', 'mine');
    commit(me, 'src/mine.ts', 'mine by me\n');
    git(me, 'push', '-q', 'origin', 'mine');
    assert.deepEqual(await paths(changes(me, t.base)), ['src/mine.ts'], how);
    t.onDevelop('src/b.ts', 'b by a colleague\n');
    git(me, 'fetch', '-q');
    if (how === 'merge') git(me, 'merge', '-q', '--no-edit', 'origin/develop');
    else git(me, 'rebase', '-q', 'origin/develop');
    git(me, 'push', '-qf', 'origin', 'mine');
    assert.deepEqual(await paths(changes(me, t.base)), ['src/mine.ts'], how);
  }
});

test('a teammate\'s commit cherry-picked onto my branch is theirs', async () => {
  const t = integrating();
  const mate = t.clone('mate');
  git(mate, 'checkout', '-q', '-b', 'theirs');
  commit(mate, 'src/b.ts', 'b by mate\n');
  git(mate, 'push', '-q', 'origin', 'theirs');
  const me = t.clone('me');
  commit(me, 'src/mine.ts', 'mine\n');
  git(me, 'cherry-pick', 'origin/theirs');
  assert.deepEqual(await paths(changes(me, t.base)), ['src/mine.ts']);
});

test('CRLF on disk is not a change, and an original and its file compare as LF', async () => {
  const t = team();
  const me = t.clone('windows');
  git(me, 'config', 'core.autocrlf', 'true');
  for (const f of ['a', 'b', 'mine']) write(me, `src/${f}.ts`, `${f} 0\r\n`);
  assert.deepEqual(await paths(changes(me, t.base)), []);
  write(me, 'src/a.ts', 'a edited\r\n');
  const own = await changes(me, t.base);
  assert.deepEqual(starts(own), [{ path: 'src/a.ts', start: sha('a 0\n') }]);
  assert.equal(own.blobs.get(sha('a 0\n')).toString(), 'a 0\n');
  // What is saved is named the same way, so two computers agree on it.
  assert.equal(own.files[0].saved, sha('a edited\n'));
});

test('many files apart: nothing holds the process for long, and the next save reuses what was hashed', async () => {
  const t = team();
  for (let i = 0; i < 3000; i += 1) write(t.origin, `many/f${i}.ts`, `export const v = ${i};\n`);
  git(t.origin, 'config', 'gc.auto', '0');
  git(t.origin, 'add', 'many');
  git(t.origin, 'commit', '-qm', 'many');
  const me = t.clone('far');
  write(me, 'src/mine.ts', 'mine\n');
  const bytes = new Map();
  const { files } = captureOverlay({ root: me, baseCommit: t.base, onBytes: (e) => bytes.set(e.path, e.bytes) });
  const cache = {};
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
  const run = async () => {
    const started = performance.now();
    last = started;
    const own = await ownChanges({ worktree: me, baseCommit: t.base, files, read: async (f) => bytes.get(f.path), cache });
    assert.deepEqual(own.files.map((f) => f.path), ['src/mine.ts']);
    return performance.now() - started;
  };
  const cold = await run();
  const warm = await run();
  clearInterval(beat);
  process.stderr.write(`measured: ${files.length} entries, cold ${Math.round(cold)} ms, warm ${Math.round(warm)} ms, longest stall ${Math.round(longest)} ms\n`);
  assert.ok(longest < 200, `stalled ${longest} ms`);
});

test('a teammate who branches off my pushed branch does not take my work from me', async () => {
  const t = integrating();
  const me = t.clone('me');
  git(me, 'checkout', '-q', '-b', 'mine');
  commit(me, 'src/mine.ts', 'mine by me\n');
  git(me, 'push', '-q', 'origin', 'mine');
  const mate = t.clone('mate');
  git(mate, 'checkout', '-q', '-b', 'theirs', 'origin/mine');
  commit(mate, 'src/b.ts', 'b on top\n');
  git(mate, 'push', '-q', 'origin', 'theirs');
  git(me, 'fetch', '-q');
  assert.deepEqual(await paths(changes(me, t.base)), ['src/mine.ts']);
});

test('a maintainer who merged everybody has nothing of theirs, and starts their edits from the merged version', async () => {
  const t = team();
  git(t.origin, 'branch', 'develop');
  const me = t.clone('maintainer');
  git(me, 'checkout', '-q', 'develop');
  for (const [name, file] of [['ann', 'a'], ['bob', 'b']]) {
    const mate = t.clone(name);
    git(mate, 'checkout', '-q', '-b', name, 'origin/develop');
    commit(mate, `src/${file}.ts`, `${file} by ${name}\n`);
    git(mate, 'push', '-q', 'origin', name);
    git(me, 'fetch', '-q');
    git(me, 'merge', '-q', '--no-ff', '--no-edit', `origin/${name}`);
  }
  git(me, 'push', '-q', 'origin', 'develop');
  assert.deepEqual(await paths(changes(me, t.base)), []);
  write(me, 'src/a.ts', 'a then edited\n');
  assert.deepEqual(starts(await changes(me, t.base)), [{ path: 'src/a.ts', start: sha('a by ann\n') }]);
});

test('a develop turned round by my merge still has my own commit as mine until somebody builds on it', async () => {
  const t = integrating();
  const me = t.clone('me');
  git(me, 'checkout', '-q', '-b', 'mine');
  commit(me, 'src/mine.ts', 'mine by me\n');
  t.onDevelop('src/b.ts', 'b by a colleague\n');
  git(me, 'fetch', '-q');
  git(me, 'merge', '-q', '--no-edit', 'origin/develop');
  git(me, 'push', '-q', 'origin', 'mine:develop');
  assert.deepEqual(starts(await changes(me, t.base)), [{ path: 'src/mine.ts', start: sha('mine 0\n') }]);
});

test('my pull request merged last: what colleagues did on develop before it is not my change', async () => {
  const t = integrating();
  const me = t.clone('me');
  // A colleague's change to a file I then touch too, on develop and not on main.
  t.onDevelop('src/c.ts', 'c by a colleague\nsecond\n');
  git(me, 'pull', '-q', '--ff-only');
  git(me, 'checkout', '-q', '-b', 'pr');
  commit(me, 'src/c.ts', 'c by a colleague\nsecond by me\n');
  git(me, 'checkout', '-q', 'develop');
  git(me, 'merge', '-q', '--no-ff', '--no-edit', 'pr');
  git(me, 'push', '-q', 'origin', 'develop');
  // Nobody built on my merge yet: it is still mine, from the colleague's version.
  assert.deepEqual(starts(await changes(me, t.base)), [{ path: 'src/c.ts', start: sha('c by a colleague\nsecond\n') }]);
  write(me, 'src/c.ts', 'c by a colleague\nthird\n');
  assert.deepEqual(starts(await changes(me, t.base)), [{ path: 'src/c.ts', start: sha('c by a colleague\nsecond\n') }]);
});

test('without user.email only the working tree counts, measured from HEAD', async () => {
  const t = integrating();
  const me = t.clone('nameless');
  commit(me, 'src/mine.ts', 'committed\n');
  git(me, 'config', 'user.email', '');
  write(me, 'src/b.ts', 'edited\n');
  const own = await changes(me, t.base);
  assert.deepEqual(starts(own), [{ path: 'src/b.ts', start: sha('b 0\n') }]);
});

test('a path no commit of mine touched starts from HEAD, one I committed from the shared point', async () => {
  const t = integrating();
  const me = t.clone('me');
  git(me, 'checkout', '-q', '-b', 'mine');
  commit(me, 'src/mine.ts', 'committed\n');
  write(me, 'src/a.ts', 'edited on top of the colleague\n');
  const own = await changes(me, t.base);
  assert.deepEqual(starts(own), [
    { path: 'src/a.ts', start: sha('a by a colleague\n') },
    { path: 'src/mine.ts', start: sha('mine 0\n') },
  ]);
  assert.ok(own.files.every((f) => Number.isInteger(f.at)));
});

test('however many newer branches there are, a merge of a colleague\'s work is not mine', async () => {
  const t = integrating();
  const me = t.clone('me', 'main');
  for (let i = 0; i < 8; i += 1) {
    git(t.origin, 'checkout', '-q', '-b', `newer${i}`, 'main');
    dated = `2030-01-0${i + 1}T00:00:00`;
    git(t.origin, 'commit', '-qm', `newer ${i}`, '--allow-empty');
  }
  dated = undefined;
  git(t.origin, 'checkout', '-q', 'main');
  git(me, 'fetch', '-q');
  git(me, 'merge', '-q', '--no-commit', '--no-ff', 'origin/develop');
  assert.deepEqual(await paths(changes(me, t.base)), []);
});

test('a name with spaces, new or edited, is an ordinary name, and the caches stay bounded', async () => {
  const t = team();
  const me = t.clone('spaces');
  write(me, 'docs/my blob notes.md', 'new\n');
  write(me, 'src/a.ts', 'edited\n');
  const cache = {};
  assert.deepEqual(await paths(changes(me, t.base, cache)), ['docs/my blob notes.md', 'src/a.ts']);
  const first = cache.ids.size;
  for (let i = 0; i < 3; i += 1) {
    commit(me, `src/more${i}.ts`, 'x\n');
    await changes(me, t.base, cache);
  }
  assert.ok(cache.ids.size <= first + 12, `${cache.ids.size} ids after three commits, ${first} at first`);
});
