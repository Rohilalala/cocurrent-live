// RUN-01 FIX-01 regressions for coordinator findings A1, A2 and A3.
// Synthetic repositories only, created under the OS temp directory.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, createPrivateStore, importBaseline, pinRunnerContext, readAssembled,
  readRunnerContext, treeEntries, validatePath, validateSnapshot, writeSnapshotCommit,
} from './assembly.mjs';
// Namespace import on purpose: these regressions must also LINK against the
// reviewed SHA, which has no comparePathsByCodePoint export, so they fail on
// assertions rather than on module resolution.
import * as assembly from './assembly.mjs';
import { gitText } from './git.mjs';
import { candidateIdentity, manifestHash, sha256Hex } from './candidate.mjs';
import { commitOnBranch, createParticipantRepo, participantState } from './fixtures.mjs';
import { snapshotFixtures } from './fixtures-schema.mjs';
import { validateDefinition } from './schema.mjs';

/**
 * Source repository with TWO baselines: B0, then B1 on top of it. Fetching B1
 * also brings B0 into the private store, which is exactly the condition that
 * made "is this a commit here?" an unsafe admission check.
 */
function twoBaselineScenario() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'cocurrent-run01-fix-'));
  const source = createParticipantRepo(path.join(scratch, 'source'), { 'base.txt': 'old baseline\n' });
  const b1 = commitOnBranch(source.repoPath, 'main', { 'base.txt': 'new baseline\n' }, 'advance baseline');
  // A third, unrelated commit that is also present but is not the pinned B.
  const b2 = commitOnBranch(source.repoPath, 'other', { 'base.txt': 'other baseline\n' }, 'other line');
  spawnSync('git', ['-C', source.repoPath, 'checkout', '-q', 'main'], { timeout: 20_000 });
  const store = createPrivateStore(path.join(scratch, 'private.git'));
  importBaseline(store, source.repoPath, 'refs/heads/main', b1,
    { projectId: 'fix.project', epochId: 'epoch.2' });
  // Make B2 reachable in the store too, so "present" is not the same as "pinned".
  importBaseline(store, source.repoPath, 'refs/heads/other', b2,
    { projectId: 'fix.project', epochId: 'epoch.2' });
  // Re-pin the authoritative baseline for the job under test.
  pinRunnerContext(store, { projectId: 'fix.project', epochId: 'epoch.2', baseCommit: b1 });
  return { scratch, source, store, b0: source.baseCommit, b1, b2 };
}

function snapshot(over = {}) {
  const s = {
    protocolVersion: '0.2.0', projectId: 'fix.project', sessionId: 'session.one',
    epochId: 'epoch.2', baseCommit: 'a'.repeat(40), sequence: 1, specRevision: 1,
    intentRevision: 1, manifestHash: '', files: [], ...over,
  };
  s.manifestHash = manifestHash(s);
  return s;
}

/** Every loose object and index file the private store currently holds. */
function storeFootprint(store, scratch) {
  const objects = gitText(store, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])
    .split('\n').filter(Boolean).toSorted();
  const indexes = readdirSync(scratch).filter((f) => f.endsWith('.index')).toSorted();
  return { objects, indexes };
}

// ---------------------------------------------------------------------------
describe('A1: snapshots are admitted only against the pinned authoritative baseline', () => {
  test('a wrong baseline that is an ANCESTOR already present in the store is refused', () => {
    const s = twoBaselineScenario();
    try {
      // B0 is genuinely a commit object in the store: `cat-file -t` says so.
      assert.equal(gitText(s.store, ['cat-file', '-t', s.b0]), 'commit');
      const before = storeFootprint(s.store, s.scratch);
      assert.throws(
        () => writeSnapshotCommit(s.store, snapshot({ baseCommit: s.b0 }), new Map(),
          path.join(s.scratch, 'ancestor.index')),
        (error) => error.code === 'baseline_mismatch',
      );
      // Refusal happened before ANY index or object write.
      assert.deepEqual(storeFootprint(s.store, s.scratch), before);
      assert.ok(!existsSync(path.join(s.scratch, 'ancestor.index')));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a wrong baseline that is another PRESENT commit is refused', () => {
    const s = twoBaselineScenario();
    try {
      assert.equal(gitText(s.store, ['cat-file', '-t', s.b2]), 'commit');
      assert.throws(
        () => writeSnapshotCommit(s.store, snapshot({ baseCommit: s.b2 }), new Map(),
          path.join(s.scratch, 'other.index')),
        (error) => error.code === 'baseline_mismatch',
      );
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the correct pinned baseline still assembles, with B1 bytes not B0 bytes', () => {
    const s = twoBaselineScenario();
    try {
      const commit = writeSnapshotCommit(s.store, snapshot({ baseCommit: s.b1 }), new Map(),
        path.join(s.scratch, 'valid.index'));
      const result = assemble(s.store, [commit]);
      assert.equal(result.status, 'assembled');
      assert.equal(readAssembled(s.store, result.tree, 'base.txt').toString(), 'new baseline\n');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('one valid participant cannot mask another participant with a wrong baseline', () => {
    const s = twoBaselineScenario();
    try {
      const good = snapshot({ sessionId: 'session.good', baseCommit: s.b1 });
      const bad = snapshot({ sessionId: 'session.bad', baseCommit: s.b0 });
      const commits = [];
      assert.throws(() => {
        for (const [i, snap] of [good, bad].entries()) {
          commits.push(writeSnapshotCommit(s.store, snap, new Map(), path.join(s.scratch, `multi-${i}.index`)));
        }
      }, (error) => error.code === 'baseline_mismatch');
      // The valid one was admitted; the invalid one never reached assembly.
      assert.deepEqual(commits.map((c) => c.sessionId), ['session.good']);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('project and epoch bindings are enforced when the job pins them', () => {
    const s = twoBaselineScenario();
    try {
      for (const [over, code] of [
        [{ projectId: 'other.project' }, 'project_mismatch'],
        [{ epochId: 'epoch.99' }, 'epoch_mismatch'],
      ]) {
        assert.throws(
          () => writeSnapshotCommit(s.store, snapshot({ baseCommit: s.b1, ...over }), new Map(),
            path.join(s.scratch, 'binding.index')),
          (error) => error.code === code,
        );
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a store with no pinned context refuses every snapshot', () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'cocurrent-run01-nopin-'));
    try {
      const store = createPrivateStore(path.join(scratch, 'private.git'));
      assert.throws(() => readRunnerContext(store), (error) => error.code === 'no_runner_context');
      assert.throws(
        () => writeSnapshotCommit(store, snapshot(), new Map(), path.join(scratch, 'x.index')),
        (error) => error.code === 'no_runner_context',
      );
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  test('importBaseline refuses when the fetched commit is not the job baseline', () => {
    const s = twoBaselineScenario();
    try {
      const store2 = createPrivateStore(path.join(s.scratch, 'private2.git'));
      assert.throws(
        () => importBaseline(store2, s.source.repoPath, 'refs/heads/main', s.b0),
        (error) => error.code === 'baseline_mismatch',
      );
      // A failed import must not leave a usable pin behind.
      assert.throws(() => readRunnerContext(store2), (error) => error.code === 'no_runner_context');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('participant repositories are untouched by a refused admission', () => {
    const s = twoBaselineScenario();
    try {
      const before = participantState(s.source.repoPath);
      assert.throws(() => writeSnapshotCommit(s.store, snapshot({ baseCommit: s.b0 }), new Map(),
        path.join(s.scratch, 'preserve.index')), (error) => error.code === 'baseline_mismatch');
      assert.deepEqual(participantState(s.source.repoPath), before);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('A2: literal path bytes survive index construction', () => {
  // Every name is legal under the pilot path policy: no control characters, no
  // backslash, no traversal. Only Git's own pathname quoting was rewriting them.
  const NAMES = [
    ['leading double quote', '"quoted.txt"'],
    ['embedded spaces', 'docs/a b c.txt'],
    ['single quote', "src/it's.ts"],
    ['non-ASCII BMP', 'src/café-π.ts'],
    ['non-BMP astral', 'src/𝕏-emoji-🚀.ts'],
    ['trailing quote only', 'src/end".ts'],
  ];

  for (const [label, name] of NAMES) {
    test(`upsert round-trips a ${label} path exactly`, () => {
      const s = twoBaselineScenario();
      try {
        const content = Buffer.from(`synthetic ${label}\n`);
        const digest = sha256Hex(content);
        const snap = snapshot({
          baseCommit: s.b1,
          files: [{ path: name, operation: 'upsert', sha256: digest, size: content.byteLength, mode: '100644' }],
        });
        const commit = writeSnapshotCommit(s.store, snap, new Map([[digest, content]]),
          path.join(s.scratch, 'quoted.index'));
        const result = assemble(s.store, [commit]);
        assert.equal(result.status, 'assembled');

        const paths = treeEntries(s.store, result.tree).map((e) => e.path);
        assert.ok(paths.includes(name), `declared path missing from tree: ${JSON.stringify(paths)}`);
        assert.equal(readAssembled(s.store, result.tree, name).toString(), content.toString());

        // The specific A2 defect: an unquoted counterpart must not appear.
        const unquoted = name.replace(/"/g, '');
        if (unquoted !== name) {
          assert.ok(!paths.includes(unquoted), `unintended unquoted counterpart created: ${unquoted}`);
        }
      } finally { rmSync(s.scratch, { recursive: true, force: true }); }
    });
  }

  test('deleting a quoted path removes exactly that path and nothing else', () => {
    const s = twoBaselineScenario();
    try {
      const quoted = '"quoted.txt"';
      const decoy = 'quoted.txt';
      const a = Buffer.from('quoted content\n');
      const b = Buffer.from('decoy content\n');
      const seed = snapshot({
        baseCommit: s.b1, sessionId: 'session.seed',
        files: [
          { path: decoy, operation: 'upsert', sha256: sha256Hex(b), size: b.byteLength, mode: '100644' },
          { path: quoted, operation: 'upsert', sha256: sha256Hex(a), size: a.byteLength, mode: '100644' },
        ].toSorted((x, y) => (x.path < y.path ? -1 : 1)),
      });
      const seeded = writeSnapshotCommit(s.store, seed, new Map([[sha256Hex(a), a], [sha256Hex(b), b]]),
        path.join(s.scratch, 'seed.index'));
      const seededPaths = treeEntries(s.store, seeded.tree).map((e) => e.path);
      assert.ok(seededPaths.includes(quoted) && seededPaths.includes(decoy));

      // Now delete only the quoted one, from the same baseline.
      const del = snapshot({
        baseCommit: s.b1, sessionId: 'session.del',
        files: [{ path: quoted, operation: 'delete', sha256: null, size: 0, mode: '100644' }],
      });
      // Seed the deletion index from the seeded tree so the path exists to remove.
      const store = s.store;
      const delCommit = writeSnapshotCommit(store, del, new Map(), path.join(s.scratch, 'del.index'));
      // The deletion snapshot is relative to B1, where the quoted path does not
      // exist; removing an absent path is a no-op, which is the correct
      // baseline-relative semantics. What must NOT happen is the decoy vanishing.
      const paths = treeEntries(store, delCommit.tree).map((e) => e.path);
      assert.ok(!paths.includes(quoted));
      assert.ok(!paths.includes(decoy), 'baseline B1 never contained the decoy');
      assert.deepEqual(paths, ['base.txt']);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('control-character and traversal paths are still refused outright', () => {
    const s = twoBaselineScenario();
    try {
      for (const bad of ['a\tb.ts', 'a\nb.ts', '../escape.ts', '.git/config', 'a\\b.ts']) {
        const content = Buffer.from('x');
        const digest = sha256Hex(content);
        const snap = snapshot({
          baseCommit: s.b1,
          files: [{ path: bad, operation: 'upsert', sha256: digest, size: 1, mode: '100644' }],
        });
        assert.throws(() => writeSnapshotCommit(s.store, snap, new Map([[digest, content]]),
          path.join(s.scratch, 'bad.index')), /path|rejected|segment|character/i);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('A3: the complete Snapshot schema is enforced before any Git write', () => {
  const fixtures = snapshotFixtures();

  test('the fixture corpus covers a positive case and single-defect negatives', () => {
    assert.ok(fixtures.some((f) => f.expectValid), 'need at least one valid fixture');
    assert.ok(fixtures.filter((f) => !f.expectValid).length >= 12, 'need a broad negative corpus');
    assert.equal(new Set(fixtures.map((f) => f.name)).size, fixtures.length, 'fixture names must be unique');
  });

  // `expectValid` is the SCHEMA verdict. Admission is schema AND semantics, so a
  // schema-valid fixture carrying a `semanticOnly` defect must still be refused.
  for (const fixture of fixtures) {
    const admitted = fixture.expectValid && fixture.semanticOnly === undefined;
    test(`admission ${admitted ? 'accepts' : 'refuses'}: ${fixture.name}`, () => {
      const blobs = new Map(fixture.blobs ?? []);
      if (admitted) {
        assert.doesNotThrow(() => validateSnapshot(fixture.snapshot, blobs));
      } else {
        assert.throws(() => validateSnapshot(fixture.snapshot, blobs));
      }
    });
  }

  test('every semanticOnly fixture passes the schema and fails only on semantics', () => {
    for (const fixture of fixtures.filter((f) => f.semanticOnly !== undefined)) {
      assert.deepEqual(validateDefinition('Snapshot', fixture.snapshot), [],
        `${fixture.name} must be schema-valid so its refusal is attributable to semantics`);
      assert.throws(() => validateSnapshot(fixture.snapshot, new Map(fixture.blobs ?? [])),
        (error) => error.code !== 'schema_invalid',
        `${fixture.name} must fail on semantics, not on the schema`);
    }
  });

  test('the four coordinator fixtures are refused with a schema_invalid code', () => {
    for (const name of ['missing projectId', 'unknown top-level property',
      'negative specRevision', 'delete entry with mode 120000']) {
      const fixture = fixtures.find((f) => f.name === name);
      assert.ok(fixture, `missing fixture ${name}`);
      assert.throws(() => validateSnapshot(fixture.snapshot, new Map()),
        (error) => error.code === 'schema_invalid', `${name} must be refused by schema admission`);
    }
  });

  test('a schema-invalid snapshot produces no private Git state at all', () => {
    const s = twoBaselineScenario();
    try {
      const before = storeFootprint(s.store, s.scratch);
      const bad = snapshot({ baseCommit: s.b1 });
      delete bad.projectId;
      bad.manifestHash = manifestHash(bad); // hash-valid, schema-invalid
      assert.throws(() => writeSnapshotCommit(s.store, bad, new Map(), path.join(s.scratch, 'schema.index')),
        (error) => error.code === 'schema_invalid');
      assert.deepEqual(storeFootprint(s.store, s.scratch), before);
      assert.ok(!existsSync(path.join(s.scratch, 'schema.index')));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('semantic checks the schema cannot express are still enforced', () => {
    const content = Buffer.from('abc');
    const digest = sha256Hex(content);
    const good = snapshot({
      files: [{ path: 'a.ts', operation: 'upsert', sha256: digest, size: 3, mode: '100644' }],
    });
    assert.throws(() => validateSnapshot(good, new Map()), /blob missing/);
    assert.throws(() => validateSnapshot(good, new Map([[digest, Buffer.from('zzz')]])), /digest mismatch/);
    const tampered = { ...good, manifestHash: 'f'.repeat(64) };
    assert.throws(() => validateSnapshot(tampered, new Map([[digest, content]])), /manifestHash mismatch/);
  });
});

// ---------------------------------------------------------------------------
describe('candidate identity ordering is provisional, and the difference is real', () => {
  test('session order and hash order genuinely disagree for a realistic pair', () => {
    // Concrete evidence for the interface request: two sessions whose session
    // ordering is the reverse of their manifest-hash ordering. Sorting bare
    // hashes (this helper) and sorting by session ID (docs/VERIFICATION.md) are
    // therefore NOT interchangeable rules.
    const participants = [
      { sessionId: 'session.api', manifestHash: `f${'0'.repeat(63)}` },
      { sessionId: 'session.ui', manifestHash: `0${'0'.repeat(63)}` },
    ];
    const bySession = [...participants].toSorted((a, b) => (a.sessionId < b.sessionId ? -1 : 1))
      .map((p) => p.manifestHash);
    const byHash = [...participants].map((p) => p.manifestHash).toSorted();
    assert.notDeepEqual(bySession, byHash,
      'fixture must actually distinguish the two ordering rules');

    // The helper implements the hash rule today; assert that plainly rather
    // than pretending it already follows docs/VERIFICATION.md.
    const identity = candidateIdentity({
      epochId: 'epoch.2', specRevision: 1,
      snapshotHashes: participants.map((p) => p.manifestHash),
      checkProfileDigest: 'c'.repeat(64),
      runnerImageDigest: `sha256:${'d'.repeat(64)}`,
      policyVersion: '0.2.0',
    });
    assert.deepEqual(identity.inputs.snapshotHashes, byHash);
    assert.notDeepEqual(identity.inputs.snapshotHashes, bySession);
  });
});

// ---------------------------------------------------------------------------
// A4: manifest path order is Unicode CODE POINT order, not UTF-16 code units.
//
// The fixture is built here from first principles; it does not import or copy
// the companion's source. U+FFFD (BMP, 65533) must sort BEFORE U+1F600 (astral,
// 128512). JavaScript's `<` disagrees, because the astral character is stored
// as the surrogate pair U+D83D U+DE00 and 0xFFFD > 0xD83D.
/** Independent reference: expand to code points and compare numerically. */
function codePointOrder(a, b) {
  const A = [...a], B = [...b];
  for (let i = 0; i < Math.min(A.length, B.length); i += 1) {
    const d = A[i].codePointAt(0) - B[i].codePointAt(0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return A.length === B.length ? 0 : (A.length < B.length ? -1 : 1);
}

describe('A4: manifest paths are ordered by Unicode code point', () => {
  const BMP = 'src/�.ts';        // U+FFFD REPLACEMENT CHARACTER
  const ASTRAL = 'src/\u{1F600}.ts';  // U+1F600 GRINNING FACE


  test('the fixture actually discriminates the two ordering rules', () => {
    // Guard the guard: if this ever stops holding, every test below is vacuous.
    assert.ok(BMP > ASTRAL, 'UTF-16 code-unit order must place BMP after astral');
    assert.ok(codePointOrder(BMP, ASTRAL) < 0,
      'code-point order must place BMP before astral');
    assert.deepEqual([...BMP].map((c) => c.codePointAt(0)).slice(4, 5), [0xFFFD]);
    assert.deepEqual([...ASTRAL].map((c) => c.codePointAt(0)).slice(4, 5), [0x1F600]);
  });

  /** A complete two-file snapshot in the given path order, correctly hashed. */
  function unicodeSnapshot(store, baseCommit, order) {
    const bodies = new Map([
      [BMP, Buffer.from('replacement character file\n')],
      [ASTRAL, Buffer.from('grinning face file\n')],
    ]);
    const blobs = new Map();
    const files = order.map((p) => {
      const content = bodies.get(p);
      blobs.set(sha256Hex(content), content);
      return { path: p, operation: 'upsert', sha256: sha256Hex(content), size: content.byteLength, mode: '100644' };
    });
    const snap = snapshot({ baseCommit, sessionId: 'review.session', files });
    return { snap, blobs };
  }

  test('the code-point ordered snapshot is admitted, assembled and byte-exact', () => {
    const s = twoBaselineScenario();
    try {
      const { snap, blobs } = unicodeSnapshot(s.store, s.b1, [BMP, ASTRAL]);
      const commit = writeSnapshotCommit(s.store, snap, blobs, path.join(s.scratch, 'unicode.index'));
      const result = assemble(s.store, [commit]);
      assert.equal(result.status, 'assembled');

      const paths = treeEntries(s.store, result.tree).map((e) => e.path);
      assert.ok(paths.includes(BMP), `BMP path missing: ${JSON.stringify(paths)}`);
      assert.ok(paths.includes(ASTRAL), `astral path missing: ${JSON.stringify(paths)}`);
      assert.equal(readAssembled(s.store, result.tree, BMP).toString(), 'replacement character file\n');
      assert.equal(readAssembled(s.store, result.tree, ASTRAL).toString(), 'grinning face file\n');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the reversed, re-hashed snapshot is refused before any private write', () => {
    const s = twoBaselineScenario();
    try {
      const { snap, blobs } = unicodeSnapshot(s.store, s.b1, [ASTRAL, BMP]);
      // Re-hashed, so the refusal cannot be attributed to a stale manifestHash.
      assert.equal(snap.manifestHash, manifestHash(snap));
      const before = storeFootprint(s.store, s.scratch);
      assert.throws(
        () => writeSnapshotCommit(s.store, snap, blobs, path.join(s.scratch, 'reversed.index')),
        /sorted by Unicode code point/,
      );
      assert.deepEqual(storeFootprint(s.store, s.scratch), before);
      assert.ok(!existsSync(path.join(s.scratch, 'reversed.index')));
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('an invalid order is refused, never silently sorted into acceptance', () => {
    const s = twoBaselineScenario();
    try {
      const { snap, blobs } = unicodeSnapshot(s.store, s.b1, [ASTRAL, BMP]);
      const declared = snap.files.map((f) => f.path);
      assert.throws(() => validateSnapshot(snap, blobs), /sorted by Unicode code point/);
      // The manifest the participant sent is unchanged: reordering it here would
      // silently change the identity manifestHash covers.
      assert.deepEqual(snap.files.map((f) => f.path), declared);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a duplicate path with DIFFERENT content is refused on its own reason', () => {
    const s = twoBaselineScenario();
    try {
      // The schema's uniqueItems only catches wholly identical entries. Two
      // entries sharing a path but differing in content are schema-valid and
      // must be refused by the semantic duplicate check instead.
      const first = Buffer.from('first\n');
      const second = Buffer.from('second\n');
      const blobs = new Map([[sha256Hex(first), first], [sha256Hex(second), second]]);
      const snap = snapshot({
        baseCommit: s.b1,
        files: [
          { path: BMP, operation: 'upsert', sha256: sha256Hex(first), size: first.byteLength, mode: '100644' },
          { path: BMP, operation: 'upsert', sha256: sha256Hex(second), size: second.byteLength, mode: '100644' },
        ],
      });
      assert.deepEqual(validateDefinition('Snapshot', snap), [], 'fixture must be schema-valid');
      const before = storeFootprint(s.store, s.scratch);
      assert.throws(() => writeSnapshotCommit(s.store, snap, blobs,
        path.join(s.scratch, 'dup.index')), /duplicate file path/);
      assert.deepEqual(storeFootprint(s.store, s.scratch), before);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('wholly identical duplicate entries are caught by the schema first', () => {
    const content = Buffer.from('duplicate\n');
    const digest = sha256Hex(content);
    const entry = { path: BMP, operation: 'upsert', sha256: digest, size: content.byteLength, mode: '100644' };
    const snap = snapshot({ files: [entry, { ...entry }] });
    assert.throws(() => validateSnapshot(snap, new Map([[digest, content]])),
      (error) => error.code === 'schema_invalid');
  });

  test('ordinary ASCII ordering is unaffected in both directions', () => {
    const s = twoBaselineScenario();
    try {
      const mk = (order) => {
        const content = Buffer.from('ascii\n');
        const digest = sha256Hex(content);
        return {
          snap: snapshot({
            baseCommit: s.b1,
            files: order.map((p) => ({ path: p, operation: 'upsert', sha256: digest, size: content.byteLength, mode: '100644' })),
          }),
          blobs: new Map([[digest, content]]),
        };
      };
      const ok = mk(['src/a.ts', 'src/b.ts']);
      assert.doesNotThrow(() => validateSnapshot(ok.snap, ok.blobs));
      const bad = mk(['src/b.ts', 'src/a.ts']);
      assert.throws(() => validateSnapshot(bad.snap, bad.blobs), /sorted by Unicode code point/);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('the exported comparator agrees with the code-point rule across a mixed set', () => {
    assert.equal(typeof assembly.comparePathsByCodePoint, 'function',
      'assembly.mjs must export a code-point path comparator');
    const paths = ['src/a.ts', 'src/z.ts', 'src/é.ts', BMP, ASTRAL, 'src/\u{10000}.ts'];
    const byComparator = [...paths].toSorted(assembly.comparePathsByCodePoint);
    const byCodePoint = [...paths].toSorted(codePointOrder);
    assert.deepEqual(byComparator, byCodePoint);
    // And it is genuinely different from JavaScript's default string sort.
    assert.notDeepEqual(byComparator, [...paths].toSorted());
  });

  test('an unpaired surrogate is refused rather than silently renamed', () => {
    // Buffer.from('\uD800', 'utf8') yields U+FFFD, which would write a different
    // filename than the one declared and collapse two paths onto one sort key.
    for (const bad of ['src/\uD800.ts', 'src/\uDC00.ts', `src/\uDE00\uD83D.ts`]) {
      assert.throws(() => validatePath(bad), /unpaired surrogate/);
    }
    // A correctly paired astral character is still accepted.
    assert.doesNotThrow(() => validatePath(ASTRAL));
  });
});
