// M1-M3 boundary regressions for materializeTree.
//
// Trees are crafted from RAW records so names and object references that
// `git update-index` would sanitize can actually be presented. Fresh synthetic
// bare stores only; no participant source is ever read.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { treeEntries } from '../proof/assembly.mjs';
import { materializeTree } from './materialize-tree.ts';
import { createBareStore, treeRecord, writeBlob, writeTree } from './tree-crafting.mjs';

const LIMITS = { maxFiles: 50, maxFileBytes: 1 << 20, maxTotalBytes: 8 << 20 };
let counter = 0;

function workspace() {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'mat-bound-')));
  const store = createBareStore(path.join(scratch, 'private.git'));
  const parent = path.join(scratch, 'out');
  mkdirSync(parent);
  return { scratch, store, parent };
}

/** Materialize and report outcome plus whether a destination was created. */
function attempt(w, tree, limits = LIMITS) {
  const name = `dest-${counter += 1}`;
  const destination = path.join(w.parent, name);
  try {
    const out = materializeTree({
      store: w.store, tree, destinationParent: w.parent, destinationName: name, limits,
    });
    return { ok: true, out, destination, created: true };
  } catch (error) {
    return { ok: false, error, destination, created: existsSync(destination) };
  }
}

const walk = (root, rel = '') => readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => {
  const next = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? walk(root, next) : [next];
});

// ---------------------------------------------------------------------------
describe('M1: a name that is not valid UTF-8 changes identity and must be refused', () => {
  test('raw bytes 78 ff are refused before the destination exists', () => {
    const w = workspace();
    try {
      const oid = writeBlob(w.store, Buffer.from('payload\n'));
      const tree = writeTree(w.store, [treeRecord('100644', Buffer.from([0x78, 0xff]), oid)]);

      // The parser must not hand back a silently repaired name. Before the fix
      // this decoded to 78 ef bf bd and materialized under that invented name.
      const entry = treeEntries(w.store, tree)[0];
      assert.equal(entry.pathValid, false, 'an undecodable name must be flagged, not repaired');
      assert.equal(entry.path, null);
      assert.equal(entry.pathBytes.toString('hex'), '78ff', 'the raw bytes must be preserved');

      const r = attempt(w, tree);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'unrepresentable_path');
      assert.equal(r.created, false, 'no destination may be created');
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('a name that legitimately CONTAINS U+FFFD is valid and materializes', () => {
    const w = workspace();
    try {
      // EF BF BD is well-formed UTF-8. It must stay distinguishable from the
      // invalid-byte case above, which is exactly what replacement decoding
      // destroyed.
      const literal = 'x�.txt';
      const oid = writeBlob(w.store, Buffer.from('real replacement char\n'));
      const tree = writeTree(w.store, [treeRecord('100644', Buffer.from(literal, 'utf8'), oid)]);

      const entry = treeEntries(w.store, tree)[0];
      assert.equal(entry.pathValid, true);
      assert.equal(entry.path, literal);
      assert.equal(entry.pathBytes.toString('hex'), '78efbfbd2e747874');

      const r = attempt(w, tree);
      assert.equal(r.ok, true, r.ok ? '' : String(r.error?.message));
      assert.deepEqual(walk(r.destination), [literal]);
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('astral, tab, newline and quote names round-trip exactly', () => {
    const w = workspace();
    try {
      const names = ['x-\u{1F600}.ts', 'tab\there.txt', 'line\nbreak.txt', '"quoted".txt', "it's.txt"];
      const oid = writeBlob(w.store, Buffer.from('ok\n'));
      // Git tree records are sorted by raw name bytes.
      const sorted = [...names].toSorted((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
      const tree = writeTree(w.store, sorted.map((n) => treeRecord('100644', n, oid)));

      assert.deepEqual(treeEntries(w.store, tree).map((e) => e.path), sorted,
        'valid names must survive parsing verbatim, including control characters');

      const r = attempt(w, tree);
      assert.equal(r.ok, true, r.ok ? '' : String(r.error?.message));
      assert.deepEqual(walk(r.destination).toSorted(), [...names].toSorted());
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('M2: filesystem aliasing must never be reported as success', () => {
  /** Measured, not assumed: does this filesystem fold these two names together? */
  function aliasesHere(parent, a, b) {
    const probe = path.join(parent, `probe-${counter += 1}`);
    mkdirSync(probe);
    writeFileSync(path.join(probe, a), 'A');
    writeFileSync(path.join(probe, b), 'B');
    return readdirSync(probe).length === 1;
  }

  test('measure the host filesystem first, so the cases below are meaningful', () => {
    const w = workspace();
    try {
      // Recorded rather than assumed. On a case-sensitive, non-normalizing
      // filesystem these cells are simply false and the cases below become
      // ordinary successes; the invariant asserted is the same either way.
      const caseFold = aliasesHere(w.parent, 'A.txt', 'a.txt');
      const unicodeNormalize = aliasesHere(w.parent, 'e\u0301.txt', '\u00e9.txt');
      console.log(`filesystem aliasing on ${process.platform}: caseFold=${caseFold} unicodeNormalize=${unicodeNormalize}`);
      assert.equal(typeof caseFold, 'boolean');
      assert.equal(typeof unicodeNormalize, 'boolean');
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  for (const [label, first, second] of [
    ['case-folded A.txt / a.txt', 'A.txt', 'a.txt'],
    ['normalization e+U+0301 / U+00E9', 'é.txt', 'é.txt'],
  ]) {
    test(`${label}: never one file silently holding the second content`, () => {
      const w = workspace();
      try {
        const probe = path.join(w.parent, `probe-${counter += 1}`);
        mkdirSync(probe);
        writeFileSync(path.join(probe, first), 'A');
        writeFileSync(path.join(probe, second), 'B');
        const aliases = readdirSync(probe).length === 1;

        const a = writeBlob(w.store, Buffer.from('FIRST'));
        const b = writeBlob(w.store, Buffer.from('SECOND'));
        const records = [[first, a], [second, b]]
          .toSorted((x, y) => Buffer.compare(Buffer.from(x[0], 'utf8'), Buffer.from(y[0], 'utf8')))
          .map(([n, o]) => treeRecord('100644', n, o));
        const r = attempt(w, writeTree(w.store, records));

        if (aliases) {
          // The defect was: success with fileCount 2 and ONE file holding SECOND.
          assert.equal(r.ok, false, 'an aliasing tree must not report success');
          assert.equal(r.error.code, 'materialization_failed');
          assert.equal(r.error.partialDirectory, r.destination,
            'a filesystem-dependent collision is reported as an explicit partial failure');
        } else {
          // Case-sensitive host: both entries are genuinely distinct.
          assert.equal(r.ok, true, 'a representable tree must still materialize');
          assert.equal(r.out.fileCount, 2);
          const onDisk = walk(r.destination).toSorted();
          assert.equal(onDisk.length, 2);
        }
      } finally { rmSync(w.scratch, { recursive: true, force: true }); }
    });
  }

  test('aliasing DIRECTORIES are caught by the final inventory check', () => {
    const w = workspace();
    try {
      const probe = path.join(w.parent, `probe-${counter += 1}`);
      mkdirSync(probe);
      mkdirSync(path.join(probe, 'A'));
      let aliases = false;
      try { mkdirSync(path.join(probe, 'a')); } catch { aliases = true; }
      if (!aliases) aliases = readdirSync(probe).length === 1;

      // A/x and a/y: distinct leaf names, so exclusive file creation alone
      // cannot catch this. Only comparing the final on-disk inventory does.
      const treeA = writeTree(w.store, [treeRecord('100644', 'x', writeBlob(w.store, Buffer.from('XX')))]);
      const treeLower = writeTree(w.store, [treeRecord('100644', 'y', writeBlob(w.store, Buffer.from('YY')))]);
      const r = attempt(w, writeTree(w.store, [
        treeRecord('40000', 'A', treeA), treeRecord('40000', 'a', treeLower),
      ]));

      if (aliases) {
        assert.equal(r.ok, false, 'directory aliasing must not report success');
        assert.equal(r.error.code, 'materialization_failed');
        assert.match(r.error.message, /inventory does not match the plan|collides/);
        assert.equal(r.error.partialDirectory, r.destination);
      } else {
        assert.equal(r.ok, true);
        assert.deepEqual(walk(r.destination).toSorted(), ['A/x', 'a/y']);
      }
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('an ordinary distinct-name tree is unaffected', () => {
    const w = workspace();
    try {
      const tree = writeTree(w.store, [
        treeRecord('100644', 'a.txt', writeBlob(w.store, Buffer.from('AAA'))),
        treeRecord('100644', 'b.txt', writeBlob(w.store, Buffer.from('BBB'))),
      ]);
      const r = attempt(w, tree);
      assert.equal(r.ok, true);
      assert.deepEqual(walk(r.destination).toSorted(), ['a.txt', 'b.txt']);
      assert.equal(readFileSync(path.join(r.destination, 'a.txt'), 'utf8'), 'AAA');
      assert.equal(readFileSync(path.join(r.destination, 'b.txt'), 'utf8'), 'BBB');
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('M3: the referenced object type is checked, not inferred', () => {
  test('a 100644 entry pointing at a TREE object is refused before writing', () => {
    const w = workspace();
    try {
      // ls-tree derives `blob` from the record's mode, and sizing succeeds
      // because every object has a size, so only the object's real type
      // distinguishes this. Before the fix it failed only AFTER the
      // destination had been created.
      const emptyTree = writeTree(w.store, []);
      const tree = writeTree(w.store, [treeRecord('100644', 'fake.txt', emptyTree)]);
      assert.equal(treeEntries(w.store, tree)[0].type, 'blob', 'ls-tree infers blob from the mode');

      const r = attempt(w, tree);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'object_not_blob');
      assert.equal(r.created, false, 'the destination must not be created');
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('a 100644 entry pointing at a COMMIT object is refused before writing', () => {
    const w = workspace();
    try {
      const emptyTree = writeTree(w.store, []);
      const commit = execFileSync('git',
        ['--git-dir', w.store, 'commit-tree', emptyTree, '-m', 'synthetic'],
        { env: { PATH: process.env.PATH, HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@x.z', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@x.z' } })
        .toString().trim();
      const tree = writeTree(w.store, [treeRecord('100644', 'fake.txt', commit)]);
      const r = attempt(w, tree);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'object_not_blob');
      assert.equal(r.created, false);
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('a real .git subtree is refused; the guard is reachable', () => {
    const w = workspace();
    try {
      // `git update-index` drops a .git path and plain hash-object rejects the
      // tree with "hasDotgit", so --literally is required to present one at
      // all. That Git refuses to BUILD it does not make the materializer's own
      // guard unreachable, and this proves it fires.
      const inner = writeTree(w.store,
        [treeRecord('100644', 'config', writeBlob(w.store, Buffer.from('[core]\n')))], { literally: true });
      const tree = writeTree(w.store, [treeRecord('40000', '.git', inner)], { literally: true });
      assert.deepEqual(treeEntries(w.store, tree).map((e) => e.path), ['.git/config']);

      const r = attempt(w, tree);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'unsafe_path');
      assert.equal(r.created, false);
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });

  test('unsupported mode, limits and a valid control still behave', () => {
    const w = workspace();
    try {
      const oid = writeBlob(w.store, Buffer.from('payload\n'));
      const symlink = writeTree(w.store, [treeRecord('120000', 'link.ts', oid)]);
      assert.equal(attempt(w, symlink).error.code, 'unsupported_mode');

      const big = writeTree(w.store, [treeRecord('100644', 'big.txt', writeBlob(w.store, Buffer.alloc(2048, 0x61)))]);
      assert.equal(attempt(w, big, { ...LIMITS, maxFileBytes: 1024 }).error.code, 'file_too_large');
      assert.equal(attempt(w, big, { ...LIMITS, maxTotalBytes: 1024 }).error.code, 'total_too_large');
      assert.equal(attempt(w, big, { ...LIMITS, maxFiles: 0 }).error.code, 'invalid_limit');

      const ok = attempt(w, writeTree(w.store, [treeRecord('100644', 'ok.txt', oid)]));
      assert.equal(ok.ok, true);
      assert.equal(readFileSync(path.join(ok.destination, 'ok.txt'), 'utf8'), 'payload\n');
    } finally { rmSync(w.scratch, { recursive: true, force: true }); }
  });
});
