// RUN-01 milestone 2: real linked-worktree baseline source, preservation across
// that layout, rename controls, file-versus-directory controls and assembly
// determinism. Synthetic repositories only, offline, no Docker.
//
// Observed Git semantics are asserted structurally: status, involved paths,
// absence of a usable tree on conflict, and exact assembled bytes read through
// NUL-aware plumbing. Human-readable Git diagnostic text is matched only where
// the conflict CLASS is the thing under test, never pinned verbatim.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, comparePathsByCodePoint, createPrivateStore, importBaseline,
  readAssembled, treeEntries, writeSnapshotCommit,
} from './assembly.mjs';
import { gitText } from './git.mjs';
import { manifestHash, sha256Hex } from './candidate.mjs';
import {
  applyWorking, commitOnBranch, createLinkedWorktreeScenario, participantState, resolveGitDirs,
} from './fixtures.mjs';

// Long enough that Git's similarity detection has something to work with, and
// deterministic so a rename is an EXACT content match rather than a guess.
const LEGACY = `${Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join('\n')}\n`;

const BASE_FILES = {
  'src/legacy.ts': LEGACY,
  'src/other.ts': 'export const other = 1;\n',
  'src/thing.ts': 'export const thing = 1;\n',
  'src/dir/inner.ts': 'export const inner = 1;\n',
  'src/keep.ts': 'export const keep = 1;\n',
};

const IDS = { projectId: 'run01.layout', epochId: 'epoch.layout' };

/** Fresh scenario: primary repo at B plus two REAL linked worktrees. */
function scenario() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'run01-layout-'));
  const s = createLinkedWorktreeScenario(scratch, BASE_FILES);
  return { scratch, ...s };
}

/** Runner side, importing the baseline FROM A LINKED WORKTREE path. */
function runner(scratch, baseCommit, sourcePath, name = 'private.git') {
  const store = createPrivateStore(path.join(scratch, name));
  importBaseline(store, sourcePath, 'refs/heads/main', baseCommit, IDS);
  return store;
}

const blobsOf = (...bufs) => new Map(bufs.map((b) => [sha256Hex(b), b]));
const up = (p, buf) => ({ path: p, operation: 'upsert', sha256: sha256Hex(buf), size: buf.byteLength, mode: '100644' });
const del = (p) => ({ path: p, operation: 'delete', sha256: null, size: 0, mode: '100644' });

function snapshotOf(sessionId, baseCommit, files) {
  const s = {
    protocolVersion: '0.2.0', ...IDS, sessionId, baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [...files].toSorted((x, y) => comparePathsByCodePoint(x.path, y.path)),
  };
  s.manifestHash = manifestHash(s);
  return s;
}

let indexCounter = 0;
const admit = (store, scratch, sessionId, baseCommit, files, blobs) =>
  writeSnapshotCommit(store, snapshotOf(sessionId, baseCommit, files), blobs,
    path.join(scratch, `private-${indexCounter += 1}.index`));

const pathsOf = (store, tree) => treeEntries(store, tree).map((e) => e.path);

// ---------------------------------------------------------------------------
describe('milestone 2 case 1: the baseline is imported from a real linked worktree', () => {
  test('the participant source is genuinely a linked worktree, resolved through Git', () => {
    const s = scenario();
    try {
      for (const wt of [s.a, s.b]) {
        assert.ok(lstatSync(path.join(wt, '.git')).isFile(),
          '.git must be a FILE in a linked worktree, not a directory');
        const dirs = resolveGitDirs(wt);
        assert.equal(dirs.isLinkedWorktree, true);
        assert.notEqual(dirs.gitDir, dirs.commonDir);
        assert.ok(dirs.gitDir.includes(`${path.sep}worktrees${path.sep}`));
        // The private index is NOT <root>/.git/index; assuming so throws ENOTDIR.
        assert.notEqual(dirs.indexPath, path.join(wt, '.git', 'index'));
        assert.equal(dirs.indexPath, path.join(dirs.gitDir, 'index'));
      }
      // Two linked worktrees of one clone share the common dir but nothing else.
      assert.equal(resolveGitDirs(s.a).commonDir, resolveGitDirs(s.b).commonDir);
      assert.notEqual(resolveGitDirs(s.a).gitDir, resolveGitDirs(s.b).gitDir);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a complete overlay from a linked worktree assembles to exact bytes and modes', () => {
    const s = scenario();
    try {
      // A committed descendant edit AND a saved dirty edit, both relative to B.
      commitOnBranch(s.a, 'session/a', { 'src/other.ts': 'export const other = 2;\n' }, 'committed');
      applyWorking(s.a, { 'src/keep.ts': 'export const keep = 9;\n' });

      const store = runner(s.scratch, s.baseCommit, s.a);
      const committed = Buffer.from('export const other = 2;\n');
      const dirty = Buffer.from('export const keep = 9;\n');
      const commit = admit(store, s.scratch, 'session.a', s.baseCommit,
        [up('src/other.ts', committed), up('src/keep.ts', dirty)], blobsOf(committed, dirty));
      const result = assemble(store, [commit]);

      assert.equal(result.status, 'assembled');
      // Both the committed descendant change and the saved dirty change survive.
      assert.equal(readAssembled(store, result.tree, 'src/other.ts').toString(), 'export const other = 2;\n');
      assert.equal(readAssembled(store, result.tree, 'src/keep.ts').toString(), 'export const keep = 9;\n');
      // Untouched baseline content is still exactly B's.
      assert.equal(readAssembled(store, result.tree, 'src/legacy.ts').toString(), LEGACY);
      assert.deepEqual(treeEntries(store, result.tree).map((e) => e.mode), Array(5).fill('100644'));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('importing B does not follow a moved HEAD of the linked worktree', () => {
    const s = scenario();
    try {
      // The worktree's own branch advances past B before the runner ever looks.
      const moved = commitOnBranch(s.a, 'session/a', { 'src/other.ts': 'moved head\n' }, 'advance');
      assert.notEqual(moved, s.baseCommit);
      const store = runner(s.scratch, s.baseCommit, s.a);
      // The pin is B, not the worktree's current HEAD.
      assert.equal(gitText(store, ['rev-parse', 'refs/private/baseline^{commit}']), s.baseCommit);
      // Stronger than expected, and worth recording: the import names
      // refs/heads/main explicitly, so the worktree's advanced branch tip never
      // enters the private store at all.
      assert.throws(() => gitText(store, ['cat-file', '-t', moved]),
        (error) => error.name === 'GitError');
      // A snapshot declaring that moved HEAD is refused on the pin, before any
      // object lookup, so the outcome does not depend on what the fetch brought.
      assert.throws(
        () => admit(store, s.scratch, 'session.a', moved, [], new Map()),
        (error) => error.code === 'baseline_mismatch',
      );
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the ancestor-present wrong-baseline refusal still holds through this layout', () => {
    const s = scenario();
    try {
      const b1 = commitOnBranch(s.primary.repoPath, 'main', { 'src/other.ts': 'b1\n' }, 'advance baseline');
      const store = runner(s.scratch, b1, s.a); // fetches main, so B0 arrives too
      assert.equal(gitText(store, ['cat-file', '-t', s.baseCommit]), 'commit');
      assert.throws(
        () => admit(store, s.scratch, 'session.a', s.baseCommit, [], new Map()),
        (error) => error.code === 'baseline_mismatch',
      );
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
/** Fingerprint every participant plus the primary source repository. */
const observe = (s) => ({
  a: participantState(s.a), b: participantState(s.b), primary: participantState(s.primary.repoPath),
});

describe('milestone 2 case 2: participant state survives the runner interval', () => {
  test('import, admission and assembly leave both linked worktrees and the primary untouched', () => {
    const s = scenario();
    try {
      // Deliberate fixture commits happen BEFORE the preservation interval.
      commitOnBranch(s.a, 'session/a', { 'src/other.ts': 'a work\n' }, 'a');
      commitOnBranch(s.b, 'session/b', { 'src/keep.ts': 'b work\n' }, 'b');

      const before = observe(s);
      assert.equal(before.a.isLinkedWorktree, true, 'preservation must cover the linked layout');
      assert.notEqual(before.a.indexSha256, null);

      const store = runner(s.scratch, s.baseCommit, s.a);
      const aBuf = Buffer.from('a work\n');
      const bBuf = Buffer.from('b work\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, [up('src/other.ts', aBuf)], blobsOf(aBuf)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/keep.ts', bBuf)], blobsOf(bBuf)),
      ]);
      assert.equal(result.status, 'assembled');
      assert.deepEqual(observe(s), before);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a refused admission and a conflicting assembly are equally non-mutating', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const before = observe(s);

      // Refusal path.
      assert.throws(() => admit(store, s.scratch, 'session.a', 'f'.repeat(40), [], new Map()),
        (error) => error.code === 'baseline_mismatch');
      assert.deepEqual(observe(s), before, 'a refused admission must not touch participants');

      // Conflict path: both sides edit the same line.
      const x = Buffer.from('export const thing = 10;\n');
      const y = Buffer.from('export const thing = 20;\n');
      const conflict = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, [up('src/thing.ts', x)], blobsOf(x)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/thing.ts', y)], blobsOf(y)),
      ]);
      assert.equal(conflict.status, 'conflict');
      assert.equal(conflict.tree, undefined);
      assert.deepEqual(observe(s), before, 'a conflicting assembly must not touch participants');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('deliberate participant commits move common refs; the runner interval does not', () => {
    const s = scenario();
    try {
      const before = observe(s);
      commitOnBranch(s.a, 'session/a', { 'src/other.ts': 'later\n' }, 'deliberate');
      const after = observe(s);
      // Recording the distinction explicitly so a legitimately moved ref is
      // never mistaken for runner mutation.
      assert.notEqual(after.a.head, before.a.head, 'a deliberate commit is expected to move HEAD');
      assert.notEqual(after.a.refs, before.a.refs, 'and to move the shared refs');
      assert.equal(after.b.head, before.b.head, 'the sibling worktree HEAD must not move');

      const runnerBefore = observe(s);
      const store = runner(s.scratch, s.baseCommit, s.a);
      const buf = Buffer.from('later\n');
      assemble(store, [admit(store, s.scratch, 'session.a', s.baseCommit, [up('src/other.ts', buf)], blobsOf(buf))]);
      assert.deepEqual(observe(s), runnerBefore, 'within the runner interval nothing may change');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 2 case 3: renames, expressed as existing delete/upsert entries', () => {
  const legacy = Buffer.from(LEGACY);
  // A rename needs no new wire operation: it is a delete of the source path and
  // an upsert of the destination carrying the same bytes.
  const renameTo = (dest) => [del('src/legacy.ts'), up(dest, legacy)];

  test('one participant renames while another edits a disjoint file', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const other = Buffer.from('export const other = 2;\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, renameTo('src/renamed.ts'), blobsOf(legacy)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/other.ts', other)], blobsOf(other)),
      ]);
      assert.equal(result.status, 'assembled');
      const paths = pathsOf(store, result.tree);
      assert.ok(paths.includes('src/renamed.ts'), 'destination must exist');
      assert.ok(!paths.includes('src/legacy.ts'), 'source must be gone');
      assert.equal(readAssembled(store, result.tree, 'src/renamed.ts').toString(), LEGACY);
      assert.equal(readAssembled(store, result.tree, 'src/other.ts').toString(), 'export const other = 2;\n');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a rename by one and an edit by another is a conflict, never an edit moved elsewhere', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const edited = Buffer.from(`${LEGACY}// edited\n`);
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, renameTo('src/renamed.ts'), blobsOf(legacy)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/legacy.ts', edited)], blobsOf(edited)),
      ]);
      assert.equal(result.status, 'conflict');
      assert.equal(result.tree, undefined);
      assert.deepEqual(result.conflicts, ['src/legacy.ts', 'src/renamed.ts']);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an identical rename by both participants deduplicates into one clean tree', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, renameTo('src/renamed.ts'), blobsOf(legacy)),
        admit(store, s.scratch, 'session.b', s.baseCommit, renameTo('src/renamed.ts'), blobsOf(legacy)),
      ]);
      assert.equal(result.status, 'assembled');
      const paths = pathsOf(store, result.tree);
      assert.ok(!paths.includes('src/legacy.ts'));
      assert.equal(paths.filter((p) => p === 'src/renamed.ts').length, 1, 'no duplicated destination');
      assert.equal(readAssembled(store, result.tree, 'src/renamed.ts').toString(), LEGACY);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the same baseline file renamed to DIFFERENT destinations is a real rename/rename conflict', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, renameTo('src/a-dest.ts'), blobsOf(legacy)),
        admit(store, s.scratch, 'session.b', s.baseCommit, renameTo('src/b-dest.ts'), blobsOf(legacy)),
      ]);
      assert.equal(result.status, 'conflict');
      assert.equal(result.tree, undefined, 'a conflict must expose no usable tree');
      // Involved paths are named: both destinations and the shared source.
      for (const p of ['src/a-dest.ts', 'src/b-dest.ts', 'src/legacy.ts']) {
        assert.ok(result.conflicts.includes(p), `${p} must be reported; got ${JSON.stringify(result.conflicts)}`);
      }
      // The CLASS of conflict is the thing under test, so match it and nothing
      // more specific; commit SHAs inside the text are not stable.
      assert.ok(result.messages.some((m) => /rename\/rename/i.test(m.message)),
        `expected a rename/rename conflict, got ${JSON.stringify(result.messages)}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a file added to a folder that another renamed stays where it was saved', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const added = Buffer.from('export const added = 1;\n');
      // Everything under src/ moves to lib/.
      const rest = pathsOf(store, s.baseCommit).filter((p) => p.startsWith('src/'));
      const contents = rest.map((p) => readAssembled(store, s.baseCommit, p));
      const moved = [...rest.map((p, i) => up(p.replace('src/', 'lib/'), contents[i])), ...rest.map((p) => del(p))]
        .toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, moved, blobsOf(...contents)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/added.ts', added)], blobsOf(added)),
      ]);
      assert.equal(result.status, 'assembled', JSON.stringify(result.messages));
      const paths = pathsOf(store, result.tree);
      assert.deepEqual(paths.filter((p) => p.startsWith('src/')), ['src/added.ts']);
      assert.ok(!paths.includes('lib/added.ts'));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a rename to a quoted, spaced and non-ASCII destination still round-trips exactly', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const dest = 'src/"renamed with spaces" café-😀.ts';
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit, renameTo(dest), blobsOf(legacy)),
      ]);
      assert.equal(result.status, 'assembled');
      const paths = pathsOf(store, result.tree);
      assert.ok(paths.includes(dest), `exact destination missing: ${JSON.stringify(paths)}`);
      assert.ok(!paths.includes(dest.replace(/"/g, '')), 'no unquoted counterpart may appear');
      assert.equal(readAssembled(store, result.tree, dest).toString(), LEGACY);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 2 case 4: file versus directory at the same path', () => {
  test('one overlay can replace a baseline FILE with a directory', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const inner = Buffer.from('now a directory member\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit,
          [del('src/thing.ts'), up('src/thing.ts/inner.ts', inner)], blobsOf(inner)),
      ]);
      assert.equal(result.status, 'assembled');
      const paths = pathsOf(store, result.tree);
      assert.ok(paths.includes('src/thing.ts/inner.ts'));
      assert.ok(!paths.includes('src/thing.ts'), 'the old file entry must be gone');
      assert.equal(readAssembled(store, result.tree, 'src/thing.ts/inner.ts').toString(), inner.toString());
      // Nothing else was quietly discarded to make the tree writable.
      assert.ok(paths.includes('src/dir/inner.ts') && paths.includes('src/keep.ts'));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('one overlay can replace a baseline DIRECTORY with a file', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const file = Buffer.from('now a plain file\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit,
          [up('src/dir', file), del('src/dir/inner.ts')], blobsOf(file)),
      ]);
      assert.equal(result.status, 'assembled');
      const paths = pathsOf(store, result.tree);
      assert.ok(paths.includes('src/dir'));
      assert.ok(!paths.includes('src/dir/inner.ts'), 'the old directory member must be gone');
      assert.equal(readAssembled(store, result.tree, 'src/dir').toString(), file.toString());
      assert.ok(paths.includes('src/thing.ts') && paths.includes('src/keep.ts'));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('file-versus-directory at the same path across participants conflicts', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const inner = Buffer.from('directory member\n');
      const edited = Buffer.from('export const thing = 2;\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit,
          [del('src/thing.ts'), up('src/thing.ts/inner.ts', inner)], blobsOf(inner)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/thing.ts', edited)], blobsOf(edited)),
      ]);
      assert.equal(result.status, 'conflict');
      assert.equal(result.tree, undefined, 'a conflict must expose no usable tree');
      // Git relocates the loser to `src/thing.ts~<commit sha>`, so the SHA suffix
      // is not stable across runs. Assert the involved path, not the mangled name.
      assert.ok(result.conflicts.some((p) => p.startsWith('src/thing.ts')),
        `contested path must be named; got ${JSON.stringify(result.conflicts)}`);
      assert.ok(result.messages.some((m) => /file\/directory/i.test(m.message)),
        `expected a file/directory conflict, got ${JSON.stringify(result.messages)}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a disjoint directory change and file change assemble normally', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const inner = Buffer.from('directory member\n');
      const keep = Buffer.from('export const keep = 2;\n');
      const result = assemble(store, [
        admit(store, s.scratch, 'session.a', s.baseCommit,
          [del('src/thing.ts'), up('src/thing.ts/inner.ts', inner)], blobsOf(inner)),
        admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/keep.ts', keep)], blobsOf(keep)),
      ]);
      assert.equal(result.status, 'assembled');
      assert.equal(readAssembled(store, result.tree, 'src/thing.ts/inner.ts').toString(), inner.toString());
      assert.equal(readAssembled(store, result.tree, 'src/keep.ts').toString(), keep.toString());
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an invalid manifest is refused, which is not the same as a genuine conflict', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const inner = Buffer.from('directory member\n');
      // Same two entries, submitted out of code-point order: an INPUT defect.
      const bad = {
        protocolVersion: '0.2.0', ...IDS, sessionId: 'session.a', baseCommit: s.baseCommit,
        sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
        files: [up('src/thing.ts/inner.ts', inner), del('src/thing.ts')],
      };
      bad.manifestHash = manifestHash(bad);
      assert.throws(() => writeSnapshotCommit(store, bad, blobsOf(inner),
        path.join(s.scratch, 'invalid.index')), /sorted by Unicode code point/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 2 case 5: assembly is deterministic under input reordering', () => {
  test('a valid assembly yields the same order, tree and commit whichever way it is fed', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const aBuf = Buffer.from('export const other = 2;\n');
      const bBuf = Buffer.from('export const keep = 2;\n');
      const a = admit(store, s.scratch, 'session.a', s.baseCommit, [up('src/other.ts', aBuf)], blobsOf(aBuf));
      const b = admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/keep.ts', bBuf)], blobsOf(bBuf));

      const forward = assemble(store, [a, b]);
      const reversed = assemble(store, [b, a]);
      assert.deepEqual(forward.order, ['session.a', 'session.b']);
      assert.deepEqual(reversed.order, forward.order, 'session-ID ordering must not depend on input order');
      assert.equal(reversed.tree, forward.tree, 'the same inputs must yield the same tree');
      assert.equal(reversed.commit, forward.commit, 'and the same aggregate commit');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a conflicting assembly classifies identically whichever way it is fed', () => {
    const s = scenario();
    try {
      const store = runner(s.scratch, s.baseCommit, s.a);
      const x = Buffer.from('export const thing = 10;\n');
      const y = Buffer.from('export const thing = 20;\n');
      const a = admit(store, s.scratch, 'session.a', s.baseCommit, [up('src/thing.ts', x)], blobsOf(x));
      const b = admit(store, s.scratch, 'session.b', s.baseCommit, [up('src/thing.ts', y)], blobsOf(y));

      const forward = assemble(store, [a, b]);
      const reversed = assemble(store, [b, a]);
      for (const r of [forward, reversed]) {
        assert.equal(r.status, 'conflict');
        assert.equal(r.tree, undefined);
      }
      assert.deepEqual(reversed.order, forward.order);
      assert.equal(reversed.failedAt, forward.failedAt);
      assert.deepEqual(reversed.mergedSoFar, forward.mergedSoFar);
      assert.deepEqual(reversed.conflicts, forward.conflicts);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
