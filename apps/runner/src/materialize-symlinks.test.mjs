// Symbolic links and submodules in the tree a check runs on. Only a link the starting commit holds,
// relative and ending inside the tree, is recreated. Nothing is executed and no container is used.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPrivateStore } from '../proof/assembly.mjs';
import { git, gitText } from '../proof/git.mjs';
import { materializeTree } from './materialize-tree.ts';

const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'run02-links-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
const STORE = createPrivateStore(path.join(SCRATCH, 'private.git'));
const PARENT = path.join(SCRATCH, 'out');
mkdirSync(PARENT);
let counter = 0;

/** A tree of `{ path: text | { link: target } | { gitlink: true } }`. */
function tree(entries) {
  const index = path.join(SCRATCH, `index-${counter += 1}`);
  const records = Object.entries(entries).map(([name, value]) => {
    if (value.gitlink) return `160000 ${'b'.repeat(40)} 0\t${name}\0`;
    const link = typeof value !== 'string';
    const oid = gitText(STORE, ['hash-object', '-w', '--stdin'], { input: link ? value.link : value });
    return `${link ? '120000' : '100644'} ${oid} 0\t${name}\0`;
  });
  git(STORE, ['update-index', '-z', '--add', '--index-info'], { indexFile: index, input: records.join('') });
  return gitText(STORE, ['write-tree', '--missing-ok'], { indexFile: index });
}

const materialize = (id, baseline = id) => materializeTree({
  store: STORE, tree: id, destinationParent: PARENT, destinationName: `c${counter += 1}`, baseline,
  limits: { maxFiles: 100, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 20 },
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

  test('a link to something the tree does not hold is refused, other letter case included', () => {
    refused({ a: 'x', link: { link: 'missing' } }, 'unsafe_symlink', /not in the project/);
    refused({ 'd/a': 'x', link: { link: 'D/a' } }, 'unsafe_symlink', /not in the project/);
    refused({ a: 'x', link: { link: 'a/' } }, 'unsafe_symlink', /not in the project/);
    refused({ a: 'x', link: { link: 'a/../a' } }, 'unsafe_symlink', /not in the project/);
    refused({ a: 'x', link: { link: '.git/config' } }, 'unsafe_symlink', /not in the project/);
  });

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

  test('a link whose target a saved change removed or renamed says so', () => {
    const start = tree({ 'd/a': 'x', 'd/b': 'y', link: { link: 'd/a' }, folder: { link: 'd' }, hop: { link: 'folder/a' } });
    for (const saved of [
      { 'd/b': 'y', link: { link: 'd/a' } },
      { 'd/renamed': 'x', 'd/b': 'y', link: { link: 'd/a' } },
      { other: 'x', folder: { link: 'd' } },
      { d: 'now a file', link: { link: 'd/a' } },
      { 'd/a': 'x', hop: { link: 'folder/a' } },
    ]) refused(saved, 'unsafe_symlink', /a saved change removed or renamed.*participant/, start);
    // Broken in the starting commit itself: that is for whoever maintains the project.
    refused({ a: 'x', link: { link: 'never' } }, 'unsafe_symlink', /whoever maintains/);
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

  test('a submodule is refused with what to do about it', () => {
    refused({ a: 'x', vendor: { gitlink: true } }, 'unsupported_entry_type', /Git submodule.*commit the files/);
  });
});
