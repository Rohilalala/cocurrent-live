// RUN-01 milestone 3: the file-mode boundary.
//
// Two things that are easy to conflate, kept apart on purpose:
//  - REFUSING an unsupported wire mode (120000 symlink, 160000 gitlink) is
//    admission coverage. It is NOT symlink or submodule support, and it proves
//    nothing about the filesystem the bytes came from: a sender that labels a
//    symlink's bytes as a regular file is not detectable from these fields.
//  - SUPPORTED mode changes between 100644 and 100755 are ordinary overlay
//    content and must round-trip exactly.
//
// Everything here is observed Git assembly behaviour on the recorded version,
// not a new product policy.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, comparePathsByCodePoint, createPrivateStore, importBaseline,
  readAssembled, treeEntries, writeSnapshotCommit,
} from './assembly.mjs';
import { gitText } from './git.mjs';
import { validateDefinition } from './schema.mjs';
import { manifestHash, sha256Hex } from './candidate.mjs';
import {
  commitOnBranch, createLinkedWorktreeScenario, createParticipantRepo,
  participantState, setExecutableBit,
} from './fixtures.mjs';

const IDS = { projectId: 'run01.modes', epochId: 'epoch.modes' };

const PLAIN = 'export const plain = 1;\n';
const SCRIPT = '#!/bin/sh\necho run\n';

/** Baseline with BOTH a regular file and an executable file. */
const BASE_FILES = {
  'src/plain.ts': PLAIN,
  'src/run.sh': { content: SCRIPT, executable: true },
  'src/other.ts': 'export const other = 1;\n',
};

function scenario() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'run01-modes-'));
  const src = createParticipantRepo(path.join(scratch, 'src'), BASE_FILES);
  const store = createPrivateStore(path.join(scratch, 'private.git'));
  importBaseline(store, src.repoPath, 'refs/heads/main', src.baseCommit, IDS);
  return { scratch, src, store, baseCommit: src.baseCommit };
}

let counter = 0;
const blobsOf = (...bufs) => new Map(bufs.map((b) => [sha256Hex(b), b]));
const up = (p, buf, mode = '100644') =>
  ({ path: p, operation: 'upsert', sha256: sha256Hex(buf), size: buf.byteLength, mode });
const del = (p, mode = '100644') => ({ path: p, operation: 'delete', sha256: null, size: 0, mode });

function snapshotOf(sessionId, baseCommit, files) {
  const s = {
    protocolVersion: '0.2.0', ...IDS, sessionId, baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [...files].toSorted((x, y) => comparePathsByCodePoint(x.path, y.path)),
  };
  s.manifestHash = manifestHash(s); // correctly rehashed, so mode is the sole defect
  return s;
}

const admit = (s, sessionId, files, blobs) =>
  writeSnapshotCommit(s.store, snapshotOf(sessionId, s.baseCommit, files), blobs,
    path.join(s.scratch, `private-${counter += 1}.index`));

/**
 * Object IDs, refs and index FILENAMES held by the private store.
 * Deliberately not index byte digests: this compares presence, not content.
 * Coordinator 2 separately verified the full private-file byte footprint.
 */
const footprint = (s) => ({
  objects: gitText(s.store, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])
    .split('\n').filter(Boolean).toSorted(),
  refs: gitText(s.store, ['show-ref']),
  indexes: readdirSync(s.scratch).filter((f) => f.endsWith('.index')).toSorted(),
});

/** NUL-aware `<mode> <path>` view of an assembled tree. */
const modeMap = (store, tree) =>
  Object.fromEntries(treeEntries(store, tree).map((e) => [e.path, e.mode]));

// ---------------------------------------------------------------------------
describe('milestone 3 case 1: unsupported wire modes are refused before any write', () => {
  // 120000 is a symlink and 160000 a gitlink. Snapshot allows neither.
  for (const mode of ['120000', '160000']) {
    for (const operation of ['upsert', 'delete']) {
      test(`${operation} carrying mode ${mode} is refused, leaving private storage untouched`, () => {
        const s = scenario();
        try {
          const content = Buffer.from('synthetic bytes\n');
          const entry = operation === 'upsert'
            ? up('src/plain.ts', content, mode)
            : del('src/plain.ts', mode);
          const snapshot = snapshotOf('session.a', s.baseCommit, [entry]);

          // The REAL schema file, read through the SAME proof interpreter that
          // admission uses. This is not an independent validator engine, so it
          // is corroboration of the rule, not of the interpreter.
          // Coordinator 2 separately ran all eight operation/mode controls
          // through Python Draft202012Validator with FormatChecker and
          // confirmed the four unsupported cases fail only at /files/0/mode
          // while the four supported controls pass.
          const schemaErrors = validateDefinition('Snapshot', snapshot);
          assert.ok(schemaErrors.some((e) => e.includes('/files/0/mode')),
            `the real schema must reject mode ${mode}; got ${JSON.stringify(schemaErrors)}`);

          const before = footprint(s);
          let result;
          assert.throws(() => {
            result = admit(s, 'session.a', [entry], blobsOf(content));
          }, (error) => error.code === 'schema_invalid');
          assert.equal(result, undefined, 'no commit may be returned');
          assert.deepEqual(footprint(s), before, 'objects, refs and indexes must be unchanged');
        } finally { rmSync(s.scratch, { recursive: true, force: true }); }
      });
    }
  }

  test('the adjacent supported modes are accepted, so the refusal is about the mode alone', () => {
    const s = scenario();
    try {
      const content = Buffer.from('export const plain = 2;\n');
      for (const mode of ['100644', '100755']) {
        const snapshot = snapshotOf('session.a', s.baseCommit, [up('src/plain.ts', content, mode)]);
        assert.deepEqual(validateDefinition('Snapshot', snapshot), []);
        const result = assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', content, mode)], blobsOf(content))]);
        assert.equal(result.status, 'assembled');
        assert.equal(modeMap(s.store, result.tree)['src/plain.ts'], mode);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('refusing an unsupported mode is not symlink or submodule support', () => {
    // Recorded as an explicit limitation rather than left to inference: these
    // fields cannot reveal that a sender relabelled a symlink's bytes as a
    // regular file, so this is admission coverage only.
    const s = scenario();
    try {
      const disguised = Buffer.from('src/plain.ts\n'); // what a symlink's blob would hold
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/decoy.ts', disguised, '100644')], blobsOf(disguised)),
      ]);
      assert.equal(result.status, 'assembled');
      assert.equal(modeMap(s.store, result.tree)['src/decoy.ts'], '100644',
        'it is accepted as a regular file, because nothing here can say otherwise');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 3 case 2: mode-only changes round-trip in both directions', () => {
  test('100644 -> 100755 with identical bytes yields exactly that mode and blob', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const baselineOid = gitText(s.store, ['rev-parse', `${s.baseCommit}:src/plain.ts`]);
      const result = assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same))]);

      assert.equal(result.status, 'assembled');
      const modes = modeMap(s.store, result.tree);
      assert.equal(modes['src/plain.ts'], '100755');
      assert.equal(readAssembled(s.store, result.tree, 'src/plain.ts').toString(), PLAIN);
      // Byte equality alone could not have proved this: the blob is unchanged.
      const entry = treeEntries(s.store, result.tree).find((e) => e.path === 'src/plain.ts');
      assert.equal(entry.oid, baselineOid, 'the blob must be identical; only the mode changed');
      // Unrelated baseline entries keep their own modes.
      assert.equal(modes['src/run.sh'], '100755');
      assert.equal(modes['src/other.ts'], '100644');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('100755 -> 100644 with identical bytes yields exactly that mode and blob', () => {
    const s = scenario();
    try {
      const same = Buffer.from(SCRIPT);
      const baselineOid = gitText(s.store, ['rev-parse', `${s.baseCommit}:src/run.sh`]);
      const result = assemble(s.store, [admit(s, 'session.a', [up('src/run.sh', same, '100644')], blobsOf(same))]);

      assert.equal(result.status, 'assembled');
      const modes = modeMap(s.store, result.tree);
      assert.equal(modes['src/run.sh'], '100644');
      assert.equal(readAssembled(s.store, result.tree, 'src/run.sh').toString(), SCRIPT);
      const entry = treeEntries(s.store, result.tree).find((e) => e.path === 'src/run.sh');
      assert.equal(entry.oid, baselineOid);
      assert.equal(modes['src/plain.ts'], '100644');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an overlay that changes neither mode nor content produces no drift', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const result = assemble(s.store, [admit(s, 'session.a', [up('src/plain.ts', same, '100644')], blobsOf(same))]);
      assert.equal(result.status, 'assembled');
      assert.deepEqual(modeMap(s.store, result.tree), {
        'src/other.ts': '100644', 'src/plain.ts': '100644', 'src/run.sh': '100755',
      });
      assert.equal(gitText(s.store, ['rev-parse', `${result.tree}`]),
        gitText(s.store, ['rev-parse', `${s.baseCommit}^{tree}`]),
        'an inert overlay must reproduce the baseline tree exactly');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 3 case 3: mode changes compose across participants', () => {
  test('an identical executable-bit change from both participants assembles once', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same)),
        admit(s, 'session.b', [up('src/plain.ts', same, '100755')], blobsOf(same)),
      ]);
      assert.equal(result.status, 'assembled');
      assert.equal(modeMap(s.store, result.tree)['src/plain.ts'], '100755');
      assert.equal(readAssembled(s.store, result.tree, 'src/plain.ts').toString(), PLAIN);
      assert.equal(treeEntries(s.store, result.tree).filter((e) => e.path === 'src/plain.ts').length, 1);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a mode change on one side and a content edit on the other keep BOTH', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const edited = Buffer.from('export const plain = 2;\n');
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same)),
        admit(s, 'session.b', [up('src/plain.ts', edited, '100644')], blobsOf(edited)),
      ]);
      // Observed Git behaviour on the recorded version, not a product policy:
      // the executable bit from A and the content from B both survive.
      assert.equal(result.status, 'assembled');
      assert.equal(modeMap(s.store, result.tree)['src/plain.ts'], '100755', "A's mode change must survive");
      assert.equal(readAssembled(s.store, result.tree, 'src/plain.ts').toString(),
        'export const plain = 2;\n', "B's content edit must survive");
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a mode change and a disjoint file edit both survive', () => {
    const s = scenario();
    try {
      const same = Buffer.from(SCRIPT);
      const other = Buffer.from('export const other = 2;\n');
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/run.sh', same, '100644')], blobsOf(same)),
        admit(s, 'session.b', [up('src/other.ts', other, '100644')], blobsOf(other)),
      ]);
      assert.equal(result.status, 'assembled');
      assert.equal(modeMap(s.store, result.tree)['src/run.sh'], '100644');
      assert.equal(readAssembled(s.store, result.tree, 'src/other.ts').toString(), 'export const other = 2;\n');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('reversing the participant order changes neither ordering nor the result', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const edited = Buffer.from('export const plain = 2;\n');
      const a = admit(s, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same));
      const b = admit(s, 'session.b', [up('src/plain.ts', edited, '100644')], blobsOf(edited));

      const forward = assemble(s.store, [a, b]);
      const reversed = assemble(s.store, [b, a]);
      assert.deepEqual(forward.order, ['session.a', 'session.b']);
      assert.deepEqual(reversed.order, forward.order);
      assert.equal(reversed.tree, forward.tree);
      assert.equal(reversed.commit, forward.commit);
      assert.equal(modeMap(s.store, reversed.tree)['src/plain.ts'], '100755');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('milestone 3 case 4: genuine conflicts with a mode change involved', () => {
  test('an executable-mode change against deletion of the same file conflicts', () => {
    const s = scenario();
    try {
      const same = Buffer.from(PLAIN);
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same)),
        admit(s, 'session.b', [del('src/plain.ts')], new Map()),
      ]);
      assert.equal(result.status, 'conflict');
      assert.equal(result.tree, undefined, 'a conflict must expose no usable tree');
      assert.deepEqual(result.conflicts, ['src/plain.ts']);
      // The CLASS is what is under test. The cause is that one side still has
      // the file, mode-changed, while the other removed it.
      assert.ok(result.messages.some((m) => /modify\/delete/i.test(m.message)),
        `expected modify/delete, got ${JSON.stringify(result.messages)}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('incompatible content edits still conflict when a mode also differs', () => {
    const s = scenario();
    try {
      const x = Buffer.from('export const plain = 10;\n');
      const y = Buffer.from('export const plain = 20;\n');
      const result = assemble(s.store, [
        admit(s, 'session.a', [up('src/plain.ts', x, '100755')], blobsOf(x)),
        admit(s, 'session.b', [up('src/plain.ts', y, '100644')], blobsOf(y)),
      ]);
      assert.equal(result.status, 'conflict');
      assert.equal(result.tree, undefined);
      assert.deepEqual(result.conflicts, ['src/plain.ts']);
      // The conflict is driven by the incompatible CONTENT. With only two
      // supported modes and one baseline there is no divergent mode/mode
      // conflict to invent here.
      assert.ok(result.messages.some((m) => /CONFLICT \(content\)/i.test(m.message)),
        `expected a content conflict, got ${JSON.stringify(result.messages)}`);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
/** Fingerprint every participant plus the primary source repository. */
const observe = (s) => ({
  a: participantState(s.a), b: participantState(s.b), primary: participantState(s.primary.repoPath),
});

describe('milestone 3 case 5: preservation covers executable bits', () => {
  function linkedScenario() {
    const scratch = mkdtempSync(path.join(tmpdir(), 'run01-modes-wt-'));
    const wt = createLinkedWorktreeScenario(scratch, BASE_FILES);
    return { scratch, ...wt };
  }

  test('the fingerprint notices a deliberate chmod that leaves bytes unchanged', () => {
    const s = linkedScenario();
    try {
      const before = participantState(s.a);
      assert.equal(before.files['src/plain.ts'].mode, '100644');
      assert.equal(before.files['src/run.sh'].mode, '100755');

      // Deliberate FIXTURE edit, made before any runner interval opens.
      setExecutableBit(s.a, 'src/plain.ts', true);
      const after = participantState(s.a);

      assert.equal(after.files['src/plain.ts'].mode, '100755', 'a chmod must be visible');
      assert.equal(after.files['src/plain.ts'].sha256, before.files['src/plain.ts'].sha256,
        'and it must be visible even though the bytes did not change');
      assert.notDeepEqual(after.files, before.files,
        'a content-only fingerprint would have missed this entirely');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('successful, refused and conflicting runner intervals preserve modes and bytes', () => {
    const s = linkedScenario();
    try {
      // All deliberate fixture work happens BEFORE the preservation interval.
      setExecutableBit(s.a, 'src/plain.ts', true);
      commitOnBranch(s.a, 'session/a', { 'src/other.ts': 'export const other = 2;\n' }, 'a work');

      const before = observe(s);
      assert.equal(before.a.isLinkedWorktree, true);
      assert.equal(before.a.files['src/plain.ts'].mode, '100755');
      assert.equal(before.primary.files['src/run.sh'].mode, '100755');

      const store = createPrivateStore(path.join(s.scratch, 'private.git'));
      importBaseline(store, s.a, 'refs/heads/main', s.baseCommit, IDS);
      const run = { scratch: s.scratch, store, baseCommit: s.baseCommit };

      // Success: a mode-only change.
      const same = Buffer.from(PLAIN);
      const ok = assemble(store, [admit(run, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same))]);
      assert.equal(ok.status, 'assembled');
      assert.deepEqual(observe(s), before, 'a successful interval must not touch participants');

      // Refusal: an unsupported wire mode.
      assert.throws(() => admit(run, 'session.a', [up('src/plain.ts', same, '120000')], blobsOf(same)),
        (error) => error.code === 'schema_invalid');
      assert.deepEqual(observe(s), before, 'a refused admission must not touch participants');

      // Conflict: mode change against deletion.
      const conflict = assemble(store, [
        admit(run, 'session.a', [up('src/plain.ts', same, '100755')], blobsOf(same)),
        admit(run, 'session.b', [del('src/plain.ts')], new Map()),
      ]);
      assert.equal(conflict.status, 'conflict');
      assert.equal(conflict.tree, undefined);
      assert.deepEqual(observe(s), before, 'a conflicting assembly must not touch participants');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
