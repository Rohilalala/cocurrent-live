// Symbolic links and submodules in the tree a check runs on. Only a link the starting commit holds,
// relative and staying inside the tree, is recreated. Nothing is executed and no container is used.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPrivateStore } from '../proof/assembly.mjs';
import { git, gitText } from '../proof/git.mjs';
import { materializeTree, materializeTreeInterruptible } from './materialize-tree.ts';

const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'run02-links-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
const STORE = createPrivateStore(path.join(SCRATCH, 'private.git'));
const PARENT = path.join(SCRATCH, 'out');
mkdirSync(PARENT);
let counter = 0;

const blobs = new Map();

/** A tree of `{ path: text | { link: target } | { gitlink: true } }`. */
function tree(entries) {
  const index = path.join(SCRATCH, `index-${counter += 1}`);
  const records = Object.entries(entries).map(([name, value]) => {
    if (value.gitlink) return `160000 ${'b'.repeat(40)} 0\t${name}\0`;
    const link = typeof value !== 'string';
    const content = link ? value.link : value;
    if (!blobs.has(content)) blobs.set(content, gitText(STORE, ['hash-object', '-w', '--stdin'], { input: content }));
    const oid = blobs.get(content);
    return `${link ? '120000' : '100644'} ${oid} 0\t${name}\0`;
  });
  git(STORE, ['update-index', '-z', '--add', '--index-info'], { indexFile: index, input: records.join('') });
  return gitText(STORE, ['write-tree', '--missing-ok'], { indexFile: index });
}

const materialize = (id, baseline = id) => materializeTree({
  store: STORE, tree: id, destinationParent: PARENT, destinationName: `c${counter += 1}`, baseline,
  limits: { maxFiles: 10_000, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 20 },
});

function refused(entries, code, message, baseline) {
  const id = tree(entries);
  const name = `c${counter + 1}`;
  assert.throws(() => materialize(id, baseline ?? id), (error) => {
    assert.equal(error.code, code, error.message);
    assert.match(error.message, message);
    return true;
  });
  assert.equal(existsSync(path.join(PARENT, name)), false, 'a refusal must leave nothing behind');
}

describe('symbolic links from the starting commit', () => {
  test('relative links to files, folders and other links are recreated as links', () => {
    const made = materialize(tree({
      'real/file.txt': 'hello\n',
      'real/deep/other.txt': 'deep\n',
      'file-link': { link: 'real/file.txt' },
      'dir-link': { link: 'real/deep' },
      'chain': { link: 'dir-link/other.txt' },
      'real/deep/up': { link: '../file.txt' },
      // Only the links' own parents exist for the last one.
      'only/links/here': { link: '../../real' },
    }));
    for (const [name, target] of [['file-link', 'real/file.txt'], ['dir-link', 'real/deep'],
      ['chain', 'dir-link/other.txt'], ['only/links/here', '../../real']]) {
      assert.ok(lstatSync(path.join(made.destination, name)).isSymbolicLink(), name);
      assert.equal(readlinkSync(path.join(made.destination, name)), target);
    }
    assert.equal(readFileSync(path.join(made.destination, 'chain'), 'utf8'), 'deep\n');
    assert.equal(made.files.filter((f) => f.mode === '120000').length, 5);
  });

  test('an absolute link is refused', () => {
    refused({ a: 'x', link: { link: '/etc/passwd' } }, 'unsafe_symlink', /absolute path/);
  });

  test('a link that leaves the tree is refused, however it is spelled', () => {
    refused({ a: 'x', link: { link: '../outside' } }, 'unsafe_symlink', /leaves the project/);
    refused({ 'd/a': 'x', 'd/link': { link: '../../d/a' } }, 'unsafe_symlink', /leaves the project/);
    // `here/..` is lexically inside, but `..` applies to where `here` led.
    refused({ 'd/a': 'x', here: { link: 'd' }, 'd/e/a': 'x', 'd/e/link': { link: '../../here/../..' } },
      'unsafe_symlink', /leaves the project/);
  });

  test('a loop is refused: link to link, and a link to a folder that holds it', () => {
    refused({ a: { link: 'b' }, b: { link: 'a' } }, 'unsafe_symlink', /loop/);
    refused({ 'p/q/x': { link: '../../r/s/y' }, 'r/s/y': { link: '../../p/q/x' } }, 'unsafe_symlink', /loop/);
    refused({ 'd/a': 'x', 'd/self': { link: '.' } }, 'unsafe_symlink', /loop/);
    refused({ 'd/e/a': 'x', 'd/e/up': { link: '..' } }, 'unsafe_symlink', /loop/);
  });

  test('a link to something that is not there is recreated as it is: it stays inside the project', () => {
    const start = tree({ 'd/a': 'x', 'd/b': 'y', link: { link: 'd/a' }, folder: { link: 'd' }, hop: { link: 'folder/a' } });
    // Whatever a saved change removed or renamed, the check runs.
    for (const saved of [
      { 'd/b': 'y', link: { link: 'd/a' } },
      { 'd/renamed': 'x', 'd/b': 'y', link: { link: 'd/a' } },
      { other: 'x', folder: { link: 'd' } },
      { d: 'now a file', link: { link: 'd/a' } },
      { 'd/a': 'x', hop: { link: 'folder/a' } },
    ]) materialize(tree(saved), start);
    const made = materialize(tree({ 'd/a': 'x', link: { link: 'gone/deeper/../there' }, git: { link: '.git/config' } }));
    assert.equal(readlinkSync(path.join(made.destination, 'link')), 'gone/deeper/../there');
  });

  test('a missing part never hides a way out of the project', () => {
    refused({ a: 'x', link: { link: 'gone/../../outside' } }, 'unsafe_symlink', /leaves the project/);
    refused({ a: 'x', 'd/link': { link: 'gone/../../..' } }, 'unsafe_symlink', /leaves the project/);
  });

  // The disk is asked, not a folding table: APFS takes `ſ` (U+017F) for `s`, which lower-casing does not.
  for (const [name, entries] of [
    ['U+017F for s', { 'x/f': 'x', 'a/b/keep': 'k', 'a/b/s': { link: '../../x' }, t: { link: 'a/b/\u017f/../..' } }],
    ['another case', { 'y/a': 'x', 'z/l2': { link: '../y' }, 'z/l1': { link: 'L2/a' } }],
    ['a folder in another case', { 'd/f': 'x', link: { link: 'D/f' } }],
  ]) {
    test(`a link that goes through a name the disk takes for another is refused: ${name}`, () => {
      const id = tree(entries);
      const probe = path.join(SCRATCH, `probe-${counter += 1}`);
      mkdirSync(path.join(probe, 's'), { recursive: true });
      const folds = existsSync(path.join(probe, name.includes('U+017F') ? '\u017f' : 'S'));
      if (!folds) return void materialize(id); // two names here, so the link leads nowhere
      assert.throws(() => materialize(id), { code: 'unsafe_symlink', message: /spells .* differently/ });
    });
  }

  test('a target that is no readable path is refused', () => {
    refused({ a: 'x', link: { link: 'a\0b' } }, 'unsafe_symlink', /not a readable path/);
    refused({ a: 'x', link: { link: `${'./'.repeat(3000)}a` } }, 'unsafe_symlink', /too long/);
  });

  test('a link that a saved change added, moved or retargeted is refused', () => {
    const start = tree({ a: 'x', b: 'y', link: { link: 'a' } });
    for (const changed of [
      { a: 'x', b: 'y', link: { link: 'a' }, added: { link: 'b' } },
      { a: 'x', b: 'y', moved: { link: 'a' } },
      { a: 'x', b: 'y', link: { link: 'b' } },
    ]) refused(changed, 'symlink_changed', /a saved change added, moved or changed/, start);
    // Deleting it, or saving a plain file in its place, is the participant's to do.
    materialize(tree({ a: 'x', b: 'y' }), start);
    materialize(tree({ a: 'x', b: 'y', link: 'now a file' }), start);
  });

  test('without a starting commit every link is refused', () => {
    const id = tree({ a: 'x', link: { link: 'a' } });
    assert.throws(() => materializeTree({
      store: STORE, tree: id, destinationParent: PARENT, destinationName: 'nobaseline',
      limits: { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 100 },
    }), { code: 'unsupported_mode' });
  });

  test('a link and a folder whose names alias are never written through', () => {
    // On a case-insensitive filesystem `Docs` and `docs` are one name: refused. Elsewhere both exist.
    const id = tree({ 'real/keep': 'x', 'docs/page': 'p', Docs: { link: 'real' } });
    let made = null;
    try {
      made = materialize(id);
    } catch (error) {
      assert.match(error.message, /alias to one path/);
      made = { destination: error.partialDirectory };
    }
    assert.equal(existsSync(path.join(made.destination, 'real/page')), false);
  });

  test('the work of resolving links is bounded and yields', async () => {
    const many = Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [`l${i}`, { link: 'a' }]));
    refused({ a: 'x', ...many }, 'too_many_links', /at most 4096/);
    // Each follows 39 long links: far more work than a real project's links ask for.
    const tangled = { 'd/f': 'x', a: { link: `${'./'.repeat(1000)}d` } };
    for (let i = 0; i < 40; i += 1) tangled[`l${i}`] = { link: `${'a/../'.repeat(39)}d` };
    refused(tangled, 'links_too_tangled', /simplify them/);
    // Under the bound it still hands the loop back, and can be given up, while it resolves.
    const long = { 'd/f': 'x', a: { link: `${'./'.repeat(1000)}d` } };
    for (let i = 0; i < 10; i += 1) long[`l${i}`] = { link: `${'a/../'.repeat(39)}d` };
    const controller = new AbortController();
    let turns = 0;
    let watching = true;
    const turn = () => { turns += 1; if (turns === 20) controller.abort(); if (watching) setImmediate(turn); };
    setImmediate(turn);
    await assert.rejects(materializeTreeInterruptible({
      store: STORE, tree: tree(long), baseline: tree(long), destinationParent: PARENT, destinationName: 'given-up',
      limits: { maxFiles: 100, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 20 }, signal: controller.signal,
    }), { name: 'PreparationCancelledError' });
    watching = false;
    assert.equal(existsSync(path.join(PARENT, 'given-up')), false, 'given up before anything was written');
  });

  test('a submodule is refused with what to do about it', () => {
    refused({ a: 'x', vendor: { gitlink: true } }, 'unsupported_entry_type', /Git submodule.*commit the files/);
  });
});
