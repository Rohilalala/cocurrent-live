// Materializing an assembled tree into a new private directory.
//
// Real synthetic Git stores and real participant fixtures, built with the
// EXISTING assembly helpers; no assembly algorithm was rewritten to make these
// tests convenient. Every store and destination lives under a fresh scratch
// directory. Nothing is executed: no candidate, no harness, no Docker.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, comparePathsByCodePoint, createPrivateStore, importBaseline, treeEntries, writeSnapshotCommit,
} from '../proof/assembly.mjs';
import { git, gitText } from '../proof/git.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { commitOnBranch, createParticipantRepo, participantState } from '../proof/fixtures.mjs';
import { isSafeTreePath, materializeTree, MaterializationError } from './materialize-tree.ts';

const IDS = { projectId: 'run02.materialize', epochId: 'epoch.mat' };
const LIMITS = { maxFiles: 100, maxFileBytes: 1 << 20, maxTotalBytes: 8 << 20 };

const BASE_FILES = {
  'src/plain.ts': 'export const plain = 1;\n',
  'src/run.sh': { content: '#!/bin/sh\necho run\n', executable: true },
  'src/empty.ts': '',
  'docs/note.md': '# note\n',
};

let counter = 0;

function scenario() {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'run02-mat-')));
  const src = createParticipantRepo(path.join(scratch, 'participant'), BASE_FILES);
  const store = createPrivateStore(path.join(scratch, 'private.git'));
  importBaseline(store, src.repoPath, 'refs/heads/main', src.baseCommit, IDS);
  const parent = path.join(scratch, 'private-materialized');
  mkdirSync(parent);
  return { scratch, src, store, parent, baseCommit: src.baseCommit };
}

const up = (p, buf, mode = '100644') =>
  ({ path: p, operation: 'upsert', sha256: sha256Hex(buf), size: buf.byteLength, mode });
const del = (p) => ({ path: p, operation: 'delete', sha256: null, size: 0, mode: '100644' });

function admit(s, sessionId, files, blobs) {
  const snapshot = {
    protocolVersion: '0.2.0', ...IDS, sessionId, baseCommit: s.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [...files].toSorted((a, b) => comparePathsByCodePoint(a.path, b.path)),
  };
  snapshot.manifestHash = manifestHash(snapshot);
  return writeSnapshotCommit(s.store, snapshot, blobs, path.join(s.scratch, `idx-${counter += 1}`));
}

const blobsOf = (...bufs) => new Map(bufs.map((b) => [sha256Hex(b), b]));

/** Full on-disk inventory of a materialized directory: path, bytes, mode. */
function walkMaterialized(root, rel = '') {
  const out = [];
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const abs = path.join(root, next);
    if (entry.isDirectory()) out.push(...walkMaterialized(root, next));
    else {
      const stat = lstatSync(abs);
      out.push({
        path: next,
        bytes: readFileSync(abs),
        mode: (stat.mode & 0o111) ? '100755' : '100644',
        isSymlink: stat.isSymbolicLink(),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
describe('materializing a real assembled tree', () => {
  test('bytes, modes and paths match both literal expectations and the exact Git tree', () => {
    const s = scenario();
    try {
      const edited = Buffer.from('export const plain = 2;\n');
      const commit = admit(s, 'session.a', [up('src/plain.ts', edited)], blobsOf(edited));
      const result = assemble(s.store, [commit]);
      assert.equal(result.status, 'assembled');

      const out = materializeTree({
        store: s.store, tree: result.tree, destinationParent: s.parent,
        destinationName: 'candidate', limits: LIMITS,
      });

      // The input tree identity is preserved verbatim in the result.
      assert.equal(out.tree, result.tree);
      assert.equal(out.destination, path.join(s.parent, 'candidate'));

      // Literal expectations, written out rather than derived from the code.
      const onDisk = walkMaterialized(out.destination);
      assert.deepEqual(onDisk.map((f) => `${f.mode} ${f.path}`), [
        '100644 docs/note.md',
        '100644 src/empty.ts',
        '100644 src/plain.ts',
        '100755 src/run.sh',
      ]);
      const byPath = Object.fromEntries(onDisk.map((f) => [f.path, f]));
      assert.deepEqual(byPath['src/plain.ts'].bytes, edited, 'the edited blob must be exact');
      assert.deepEqual(byPath['src/run.sh'].bytes, Buffer.from('#!/bin/sh\necho run\n'));
      assert.equal(byPath['src/empty.ts'].bytes.byteLength, 0, 'an empty file must materialize as empty');
      assert.deepEqual(byPath['docs/note.md'].bytes, Buffer.from('# note\n'));
      assert.ok(onDisk.every((f) => !f.isSymlink));

      // And independently against the exact Git tree it came from.
      const fromGit = treeEntries(s.store, result.tree)
        .map((e) => ({ path: e.path, mode: e.mode, bytes: git(s.store, ['cat-file', 'blob', e.oid]).stdout }))
        .toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
      assert.deepEqual(onDisk.map((f) => ({ path: f.path, mode: f.mode, bytes: f.bytes })), fromGit);

      assert.equal(out.fileCount, 4);
      assert.equal(out.totalBytes, fromGit.reduce((n, f) => n + f.bytes.byteLength, 0));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a cumulative multi-participant assembly materializes every contribution', () => {
    const s = scenario();
    try {
      const a = Buffer.from('export const plain = 10;\n');
      const b = Buffer.from('# note\nfrom b\n');
      const c = Buffer.from('export const added = true;\n');
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/plain.ts', a)], blobsOf(a)),
        admit(s, 'session.b', [up('docs/note.md', b)], blobsOf(b)),
        admit(s, 'session.c', [up('src/added.ts', c), del('src/empty.ts')], blobsOf(c)),
      ]);
      assert.equal(result.status, 'assembled');

      const out = materializeTree({
        store: s.store, tree: result.tree, destinationParent: s.parent,
        destinationName: 'combined', limits: LIMITS,
      });
      const byPath = Object.fromEntries(walkMaterialized(out.destination).map((f) => [f.path, f]));

      assert.deepEqual(byPath['src/plain.ts'].bytes, a, "session.a's change must survive");
      assert.deepEqual(byPath['docs/note.md'].bytes, b, "session.b's change must survive");
      assert.deepEqual(byPath['src/added.ts'].bytes, c, "session.c's new file must survive");
      assert.equal(byPath['src/empty.ts'], undefined, "session.c's deletion must survive");
      assert.equal(byPath['src/run.sh'].mode, '100755', 'an untouched executable keeps its mode');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('participant HEAD, refs, index bytes and working files are untouched', () => {
    const s = scenario();
    try {
      commitOnBranch(s.src.repoPath, 'main', { 'docs/note.md': '# note\nparticipant work\n' }, 'participant work');
      const edited = Buffer.from('export const plain = 3;\n');
      const result = assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', edited)], blobsOf(edited))]);

      const before = participantState(s.src.repoPath);
      materializeTree({
        store: s.store, tree: result.tree, destinationParent: s.parent,
        destinationName: 'preserve', limits: LIMITS,
      });
      assert.deepEqual(participantState(s.src.repoPath), before,
        'materialization must not touch the participant at all');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('identity and object-type refusals', () => {
  test('a symbolic name is refused; only a full object id is accepted', () => {
    const s = scenario();
    try {
      const result = assemble(s.store, [admit(s, 'session.a', [], new Map())]);
      for (const symbolic of ['HEAD', 'refs/private/baseline', `${result.commit}^{tree}`, 'main', result.tree.slice(0, 12)]) {
        assert.throws(() => materializeTree({
          store: s.store, tree: symbolic, destinationParent: s.parent,
          destinationName: 'sym', limits: LIMITS,
        }), (e) => e instanceof MaterializationError && e.code === 'tree_not_full_oid', String(symbolic));
      }
      assert.equal(existsSync(path.join(s.parent, 'sym')), false, 'no destination may be created');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a missing object and a non-tree object are both refused', () => {
    const s = scenario();
    try {
      const result = assemble(s.store, [admit(s, 'session.a', [], new Map())]);
      assert.throws(() => materializeTree({
        store: s.store, tree: 'a'.repeat(40), destinationParent: s.parent,
        destinationName: 'absent', limits: LIMITS,
      }), (e) => e.code === 'object_missing');

      // A commit is a real object of the wrong type.
      assert.equal(gitText(s.store, ['cat-file', '-t', result.commit]), 'commit');
      assert.throws(() => materializeTree({
        store: s.store, tree: result.commit, destinationParent: s.parent,
        destinationName: 'commit', limits: LIMITS,
      }), (e) => e.code === 'object_not_tree');

      // A blob likewise.
      const blob = treeEntries(s.store, result.tree)[0].oid;
      assert.throws(() => materializeTree({
        store: s.store, tree: blob, destinationParent: s.parent,
        destinationName: 'blob', limits: LIMITS,
      }), (e) => e.code === 'object_not_tree');

      for (const name of ['absent', 'commit', 'blob']) {
        assert.equal(existsSync(path.join(s.parent, name)), false);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
/** Write a blob into the private store and return its oid. */
const blob = (store, text) => gitText(store, ['hash-object', '-w', '-t', 'blob', '--stdin'], { input: Buffer.from(text) });

describe('unsafe and unsupported tree entries refuse before any write', () => {
  /** Build a tree directly, so unsupported entries can actually be expressed. */
  function treeWith(store, records) {
    const index = path.join(path.dirname(store), `craft-${counter += 1}.index`);
    git(store, ['update-index', '-z', '--index-info'], {
      indexFile: index,
      input: Buffer.concat(records.map((r) => Buffer.concat([
        Buffer.from(`${r.mode} ${r.oid} 0\t`), Buffer.from(r.path, 'utf8'), Buffer.from([0]),
      ]))),
    });
    return gitText(store, ['write-tree'], { indexFile: index });
  }
  test('a symlink entry, a gitlink entry and a control-directory path are refused', () => {
    const s = scenario();
    try {
      const oid = blob(s.store, 'payload\n');
      const cases = [
        // A symlink lists as type `blob` with mode 120000, so the MODE check
        // catches it; a gitlink lists as type `commit`, so the TYPE check does.
        // Both are refused, by the rule that actually applies to each.
        { name: 'symlink', records: [{ mode: '120000', oid, path: 'link.ts' }], code: 'unsupported_mode' },
        { name: 'gitlink', records: [{ mode: '160000', oid: 'b'.repeat(40), path: 'sub' }], code: 'unsupported_entry_type' },
      ];
      for (const c of cases) {
        const tree = treeWith(s.store, c.records);
        assert.throws(() => materializeTree({
          store: s.store, tree, destinationParent: s.parent, destinationName: c.name, limits: LIMITS,
        }), (e) => e.code === c.code, `${c.name} expected ${c.code}`);
        assert.equal(existsSync(path.join(s.parent, c.name)), false,
          `${c.name} must not leave a destination behind`);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('Git itself will not record a control-directory path, so that guard is defence in depth', () => {
    const s = scenario();
    try {
      const oid = blob(s.store, 'payload\n');
      // Measured, not assumed: `git update-index` prints "Ignoring path .git/..."
      // and silently drops the entry, so a tree cannot carry one by this route
      // and the materializer's own `unsafe_path` refusal cannot be reached
      // through real Git output here. The predicate test below covers the rule
      // directly; this records why the end-to-end route does not exercise it.
      for (const dotGitPath of ['.git/config', 'sub/.git/config']) {
        const tree = treeWith(s.store, [{ mode: '100644', oid, path: dotGitPath }]);
        assert.deepEqual(treeEntries(s.store, tree), [], `${dotGitPath} must not survive into a tree`);
        const out = materializeTree({
          store: s.store, tree, destinationParent: s.parent,
          destinationName: `empty-${dotGitPath.replace(/[^a-z]/g, '')}`, limits: LIMITS,
        });
        assert.equal(out.fileCount, 0, 'an empty tree materializes as an empty directory');
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the path safety predicate matches the refusals it backs', () => {
    for (const bad of ['', '/abs', '../up', 'a/../b', './a', 'a//b', 'a\\b', 'a\0b', 'C:/x', '.git/x', 'x/.git/y', '.GIT/x']) {
      assert.equal(isSafeTreePath(bad), false, JSON.stringify(bad));
    }
    for (const ok of ['a.ts', 'src/a.ts', 'src/café-😀.ts', 'a/b/c/d.txt']) {
      assert.equal(isSafeTreePath(ok), true, ok);
    }
  });
});

// ---------------------------------------------------------------------------
describe('limits and destination refusals', () => {
  function assembled(s) {
    const edited = Buffer.from('export const plain = 4;\n');
    return assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', edited)], blobsOf(edited))]);
  }

  test('non-positive or unsafe limits are refused', () => {
    const s = scenario();
    try {
      const tree = assembled(s).tree;
      for (const key of ['maxFiles', 'maxFileBytes', 'maxTotalBytes']) {
        for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
          assert.throws(() => materializeTree({
            store: s.store, tree, destinationParent: s.parent, destinationName: 'lim',
            limits: { ...LIMITS, [key]: bad },
          }), (e) => e.code === 'invalid_limit' && e.message.includes(key), `${key}=${String(bad)}`);
        }
      }
      assert.equal(existsSync(path.join(s.parent, 'lim')), false);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('file-count, per-file and total limits each refuse before writing', () => {
    const s = scenario();
    try {
      const tree = assembled(s).tree;
      const total = treeEntries(s.store, tree)
        .reduce((n, e) => n + git(s.store, ['cat-file', 'blob', e.oid]).stdout.byteLength, 0);

      assert.throws(() => materializeTree({
        store: s.store, tree, destinationParent: s.parent, destinationName: 'count',
        limits: { ...LIMITS, maxFiles: 3 },
      }), (e) => e.code === 'too_many_files');

      assert.throws(() => materializeTree({
        store: s.store, tree, destinationParent: s.parent, destinationName: 'perfile',
        limits: { ...LIMITS, maxFileBytes: 5 },
      }), (e) => e.code === 'file_too_large');

      assert.throws(() => materializeTree({
        store: s.store, tree, destinationParent: s.parent, destinationName: 'total',
        limits: { ...LIMITS, maxTotalBytes: total - 1 },
      }), (e) => e.code === 'total_too_large');

      for (const n of ['count', 'perfile', 'total']) {
        assert.equal(existsSync(path.join(s.parent, n)), false, `${n} must not exist`);
      }
      // Exactly at the total limit is fine: a cap is not an off-by-one refusal.
      const ok = materializeTree({
        store: s.store, tree, destinationParent: s.parent, destinationName: 'exact',
        limits: { ...LIMITS, maxTotalBytes: total },
      });
      assert.equal(ok.totalBytes, total);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an existing destination is refused and left completely untouched', () => {
    const s = scenario();
    try {
      const tree = assembled(s).tree;
      const occupied = path.join(s.parent, 'occupied');
      mkdirSync(occupied);
      writeFileSync(path.join(occupied, 'pre-existing.txt'), 'do not touch me\n');

      assert.throws(() => materializeTree({
        store: s.store, tree, destinationParent: s.parent, destinationName: 'occupied', limits: LIMITS,
      }), (e) => e.code === 'destination_exists');

      assert.deepEqual(readdirSync(occupied), ['pre-existing.txt']);
      assert.equal(readFileSync(path.join(occupied, 'pre-existing.txt'), 'utf8'), 'do not touch me\n');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a bad store, parent or destination name is refused', () => {
    const s = scenario();
    try {
      const tree = assembled(s).tree;
      assert.throws(() => materializeTree({ store: 'relative', tree, destinationParent: s.parent, destinationName: 'x', limits: LIMITS }),
        (e) => e.code === 'store_not_absolute');
      assert.throws(() => materializeTree({ store: s.store, tree, destinationParent: 'relative', destinationName: 'x', limits: LIMITS }),
        (e) => e.code === 'parent_not_absolute');
      for (const bad of ['', '.', '..', 'a/b', `a${path.sep}b`]) {
        assert.throws(() => materializeTree({ store: s.store, tree, destinationParent: s.parent, destinationName: bad, limits: LIMITS }),
          (e) => e.code === 'invalid_destination_name', JSON.stringify(bad));
      }
      assert.throws(() => materializeTree({
        store: s.store, tree, destinationParent: path.join(s.parent, 'no-such-parent'), destinationName: 'x', limits: LIMITS,
      }), (e) => e.code === 'destination_unusable');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('a mid-write failure cannot be reported as success', () => {
  test('an injected write failure throws, names the partial directory and deletes nothing', () => {
    const s = scenario();
    try {
      const edited = Buffer.from('export const plain = 5;\n');
      const tree = assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', edited)], blobsOf(edited))]).tree;
      const destination = path.join(s.parent, 'partial');

      // Deterministic mid-write failure: fail the SECOND file write, so the
      // destination exists and is genuinely half-populated.
      //
      // Seam note: the writer uses exclusive openSync plus writeSync rather than
      // writeFileSync, because two tree names can alias to one filesystem path
      // and O_EXCL is what turns that into a failure instead of a silent
      // overwrite. This patches the call the writer actually makes.
      let writes = 0;
      const original = fs.writeSync;
      fs.writeSync = function patched(fd, ...rest) {
        writes += 1;
        if (writes === 2) throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
        return original.call(fs, fd, ...rest);
      };
      syncBuiltinESMExports();
      let thrown = null;
      try {
        materializeTree({
          store: s.store, tree, destinationParent: s.parent, destinationName: 'partial', limits: LIMITS,
        });
      } catch (error) { thrown = error; } finally {
        fs.writeSync = original;
        syncBuiltinESMExports();
      }

      assert.ok(writes >= 2, 'the injected failure must actually have been reached');
      assert.ok(thrown instanceof MaterializationError, 'a mid-write failure must throw, never return');
      assert.equal(thrown.code, 'materialization_failed');
      // The partial directory is REPORTED for operator cleanup, not deleted and
      // never presented as materialized.
      assert.equal(thrown.partialDirectory, destination);
      assert.equal(existsSync(destination), true, 'the partial directory must be left in place');
      const leftover = walkMaterialized(destination);
      // The failing entry's file is CREATED by the exclusive open before its
      // write throws, so it is present but empty. That is exactly why the
      // directory is reported as partial rather than materialized: what is on
      // disk is neither complete nor trustworthy.
      assert.ok(leftover.length >= 1 && leftover.length <= 2,
        `expected a partially written directory, found ${JSON.stringify(leftover.map((f) => f.path))}`);
      assert.ok(leftover.some((f) => f.bytes.byteLength > 0), 'the first file was written in full');
      assert.ok(leftover.some((f) => f.bytes.byteLength === 0),
        'the entry whose write failed is present but empty');

      // Nothing outside the destination was removed.
      assert.equal(existsSync(s.store), true);
      assert.equal(existsSync(s.src.repoPath), true);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a parent that cannot hold a new directory produces no destination at all', () => {
    const s = scenario();
    try {
      const tree = assemble(s.store, [admit(s, 'session.a', [], new Map())]).tree;
      const brokenParent = path.join(s.scratch, 'broken-parent');
      mkdirSync(brokenParent);
      chmodSync(brokenParent, 0o500); // read and traverse, but not writable
      let refusal = null;
      try {
        materializeTree({
          store: s.store, tree, destinationParent: brokenParent, destinationName: 'partial', limits: LIMITS,
        });
      } catch (error) { refusal = error; } finally { chmodSync(brokenParent, 0o700); }

      assert.ok(refusal instanceof MaterializationError);
      assert.equal(refusal.code, 'destination_unusable');
      assert.equal(refusal.partialDirectory, null, 'nothing was created, so nothing is partial');
      assert.equal(existsSync(path.join(brokenParent, 'partial')), false);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
