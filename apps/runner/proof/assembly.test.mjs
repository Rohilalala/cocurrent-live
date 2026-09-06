// RUN-01 first milestone proof: private two-participant assembly.
// Positive (disjoint), negative (same-line conflict) and participant-state
// preservation, run against synthetic repositories only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assemble, createPrivateStore, importBaseline, listTree, readAssembled,
  validatePath, validateSnapshot, writeSnapshotCommit,
} from './assembly.mjs';
import { gitText } from './git.mjs';
import { candidateIdentity, manifestHash } from './candidate.mjs';
import {
  applyWorking, captureOverlay, commitOnBranch, createParticipantRepo, participantState,
} from './fixtures.mjs';

const BASE_FILES = {
  'apps/frontend/account.ts': 'export const accountEmail = "base";\n',
  'apps/backend/account.ts': 'export function account() {\n  return { id: 1 };\n}\n',
  'README.md': '# fixture\n',
};

/** Two participants cloned from one repository so both share the exact same B. */
function scenario() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'cocurrent-run01-'));
  const origin = createParticipantRepo(path.join(scratch, 'origin'), BASE_FILES);
  const clone = (name) => {
    const dest = path.join(scratch, name);
    const res = spawnSync('git', ['clone', '-q', origin.repoPath, dest], { timeout: 20_000 });
    if (res.status !== 0) throw new Error(`clone failed: ${res.stderr}`);
    return dest;
  };
  return { scratch, baseCommit: origin.baseCommit, ui: clone('ws-ui'), api: clone('ws-api') };
}

function capture(repoPath, sessionId, baseCommit, sequence) {
  return captureOverlay({
    repoPath, baseCommit, projectId: 'fixture.account', sessionId,
    epochId: 'epoch.1', sequence, specRevision: 3, intentRevision: 1,
  });
}

/** Runner side: private store, synthetic commits, deterministic assembly. */
function runAssembly(scratch, baseCommit, sourceRepo, overlays, binding = {}) {
  const store = createPrivateStore(path.join(scratch, 'private-store.git'));
  // importBaseline verifies the fetched commit against the runner's own job
  // input and PINS it, which is what later snapshot admission compares against.
  importBaseline(store, sourceRepo, 'refs/heads/main', baseCommit, binding);
  const commits = overlays.map((o, i) =>
    writeSnapshotCommit(store, o.snapshot, o.blobs, path.join(scratch, `private-${i}.index`)));
  return { store, commits, result: assemble(store, commits) };
}

test('disjoint two-participant overlays assemble and contain BOTH changes', () => {
  const s = scenario();
  try {
    // ui: one COMMITTED descendant change plus one saved-but-uncommitted file.
    commitOnBranch(s.ui, 'agent/ui', {
      'apps/frontend/account.ts': 'export const accountEmail = "ui";\n',
    }, 'ui committed work');
    applyWorking(s.ui, { 'apps/frontend/notes.ts': 'export const note = "dirty";\n' });
    // api: disjoint file.
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 2 };\n}\n',
    }, 'api committed work');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 7),
      capture(s.api, 'session.api', s.baseCommit, 9),
    ];
    // The overlay is complete state vs B, not `git diff HEAD`: it carries the
    // committed change AND the dirty file.
    const uiPaths = overlays[0].snapshot.files.map((f) => f.path);
    assert.deepEqual(uiPaths, ['apps/frontend/account.ts', 'apps/frontend/notes.ts']);

    const { store, result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'assembled');
    assert.deepEqual(result.order, ['session.api', 'session.ui']); // deterministic sessionId order

    assert.equal(readAssembled(store, result.tree, 'apps/frontend/account.ts').toString(),
      'export const accountEmail = "ui";\n');
    assert.equal(readAssembled(store, result.tree, 'apps/frontend/notes.ts').toString(),
      'export const note = "dirty";\n');
    assert.equal(readAssembled(store, result.tree, 'apps/backend/account.ts').toString(),
      'export function account() {\n  return { id: 2 };\n}\n');
    assert.equal(readAssembled(store, result.tree, 'README.md').toString(), '# fixture\n');
    assert.equal(listTree(store, result.tree).length, 4);
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('same-line edits produce a real assembly conflict with bounded evidence', () => {
  const s = scenario();
  try {
    commitOnBranch(s.ui, 'agent/ui', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 10 };\n}\n',
    }, 'ui edits shared line');
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 20 };\n}\n',
    }, 'api edits shared line');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 4),
      capture(s.api, 'session.api', s.baseCommit, 5),
    ];
    const { result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);

    assert.equal(result.status, 'conflict');
    assert.equal(result.tree, undefined, 'no assembled tree may be produced after a conflict');
    assert.deepEqual(result.conflicts, ['apps/backend/account.ts']);
    assert.equal(result.failedAt, 'session.ui');
    assert.deepEqual(result.mergedSoFar, ['session.api']);
    assert.ok(result.messages.some((m) => m.message.includes('CONFLICT')), 'git conflict message retained');
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('assembly never touches participant HEAD, refs, reflog, index bytes or files', () => {
  const s = scenario();
  try {
    commitOnBranch(s.ui, 'agent/ui', {
      'apps/frontend/account.ts': 'export const accountEmail = "ui";\n',
    }, 'ui work');
    applyWorking(s.ui, { 'apps/frontend/notes.ts': 'note\n' });
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 2 };\n}\n',
    }, 'api work');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 2),
      capture(s.api, 'session.api', s.baseCommit, 3),
    ];
    // Fixture setup is finished; the preservation interval starts here and
    // covers baseline import, synthetic commit construction and assembly.
    const before = { ui: participantState(s.ui), api: participantState(s.api) };
    const { result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    const after = { ui: participantState(s.ui), api: participantState(s.api) };

    assert.equal(result.status, 'assembled');
    assert.deepEqual(after, before);
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('unsafe overlay input is rejected before any Git write', () => {
  const unsafePaths = ['/etc/passwd', '../escape.ts', 'a/../../b.ts', 'a\\b.ts', 'a\0b', '.git/config', '',
    'a\tb.ts', 'a\nb.ts', '-oProxyCommand', 'a//b.ts', './a.ts'];
  for (const bad of unsafePaths) {
    assert.throws(() => validatePath(bad), /path|rejected|segment|character/i, `should reject ${JSON.stringify(bad)}`);
  }
  const snapshot = {
    protocolVersion: '0.2.0', projectId: 'p', sessionId: 'session.ui', epochId: 'epoch.1',
    baseCommit: 'a'.repeat(40), sequence: 1, specRevision: 1, intentRevision: 1,
    manifestHash: '', files: [{ path: 'a.ts', operation: 'upsert', sha256: 'b'.repeat(64), size: 3, mode: '100644' }],
  };
  snapshot.manifestHash = manifestHash(snapshot);
  assert.throws(() => validateSnapshot(snapshot, new Map()), /blob missing/);
  const content = Buffer.from('abc');
  const wrongDigest = new Map([['b'.repeat(64), content]]);
  assert.throws(() => validateSnapshot(snapshot, wrongDigest), /digest mismatch/);
});

test('candidate identity binds every declared input', () => {
  const base = {
    epochId: 'epoch.1', specRevision: 3,
    snapshotHashes: ['b'.repeat(64), 'a'.repeat(64)],
    checkProfileDigest: 'c'.repeat(64),
    runnerImageDigest: 'sha256:' + 'd'.repeat(64),
    policyVersion: '0.2.0',
  };
  const id = candidateIdentity(base);
  assert.match(id.digest, /^[a-f0-9]{64}$/);
  // set ordering is normalised, so hash order does not change identity
  assert.equal(candidateIdentity({ ...base, snapshotHashes: ['a'.repeat(64), 'b'.repeat(64)] }).digest, id.digest);
  for (const key of ['epochId', 'specRevision', 'checkProfileDigest', 'runnerImageDigest']) {
    const changed = { ...base, [key]: typeof base[key] === 'number' ? base[key] + 1 : `${base[key]}x` };
    assert.notEqual(candidateIdentity(changed).digest, id.digest, `${key} must change candidate identity`);
  }
  assert.throws(() => candidateIdentity({ ...base, epochId: undefined }), /missing: epochId/);
});

// --- Extended RUN-01 assembly cases -----------------------------------------

/** Same as scenario(), with a third participant clone. */
function scenario3() {
  const s = scenario();
  const res = spawnSync('git', ['clone', '-q', path.join(s.scratch, 'origin'), path.join(s.scratch, 'ws-docs')],
    { timeout: 20_000 });
  if (res.status !== 0) throw new Error(`clone failed: ${res.stderr}`);
  return { ...s, docs: path.join(s.scratch, 'ws-docs') };
}

test('identical changes from two participants deduplicate into one clean tree', () => {
  const s = scenario();
  try {
    const identical = 'export const accountEmail = "agreed";\n';
    commitOnBranch(s.ui, 'agent/ui', { 'apps/frontend/account.ts': identical }, 'ui');
    commitOnBranch(s.api, 'agent/api', { 'apps/frontend/account.ts': identical }, 'api');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 1),
      capture(s.api, 'session.api', s.baseCommit, 1),
    ];
    // Same content on both sides means the same sha256 and the same blob.
    assert.equal(overlays[0].snapshot.files[0].sha256, overlays[1].snapshot.files[0].sha256);

    const { store, result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'assembled');
    assert.equal(readAssembled(store, result.tree, 'apps/frontend/account.ts').toString(), identical);
    assert.equal(listTree(store, result.tree).length, 3);
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('delete against modify of the same file is a real conflict', () => {
  const s = scenario();
  try {
    applyWorking(s.ui, { 'apps/backend/account.ts': null });
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 2 };\n}\n',
    }, 'api keeps and edits the file');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 1),
      capture(s.api, 'session.api', s.baseCommit, 1),
    ];
    assert.deepEqual(overlays[0].snapshot.files,
      [{ path: 'apps/backend/account.ts', operation: 'delete', sha256: null, size: 0, mode: '100644' }]);

    const { result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'conflict');
    assert.equal(result.tree, undefined);
    assert.deepEqual(result.conflicts, ['apps/backend/account.ts']);
    assert.ok(result.messages.some((m) => /CONFLICT \(modify\/delete\)/.test(m.message)),
      `expected a modify/delete conflict, got ${JSON.stringify(result.messages)}`);
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('a deletion on one side survives assembly with a disjoint change on the other', () => {
  const s = scenario();
  try {
    applyWorking(s.ui, { 'README.md': null });
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 2 };\n}\n',
    }, 'api');

    const overlays = [
      capture(s.ui, 'session.ui', s.baseCommit, 1),
      capture(s.api, 'session.api', s.baseCommit, 1),
    ];
    const { store, result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'assembled');
    assert.deepEqual(listTree(store, result.tree).map((l) => l.split('\t')[1]),
      ['apps/backend/account.ts', 'apps/frontend/account.ts']);
    // Signature change from the reviewed implementation, documented in RUN-01-02:
    // readAssembled resolves through an exact NUL-delimited tree lookup instead
    // of `<tree>:<path>` revision syntax, so an absent path is now an explicit
    // typed refusal rather than a bare non-zero git exit.
    assert.throws(() => readAssembled(store, result.tree, 'README.md'),
      (error) => error.code === 'path_absent');
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('three disjoint participants all survive the aggregate ancestry', () => {
  const s = scenario3();
  try {
    commitOnBranch(s.ui, 'agent/ui', { 'apps/frontend/account.ts': 'export const accountEmail = "ui";\n' }, 'ui');
    commitOnBranch(s.api, 'agent/api', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 2 };\n}\n',
    }, 'api');
    applyWorking(s.docs, { 'README.md': '# fixture\ndocs change\n' });

    const overlays = [
      capture(s.docs, 'session.docs', s.baseCommit, 1),
      capture(s.ui, 'session.ui', s.baseCommit, 1),
      capture(s.api, 'session.api', s.baseCommit, 1),
    ];
    const { store, commits, result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'assembled');
    assert.deepEqual(result.order, ['session.api', 'session.docs', 'session.ui']);
    assert.equal(readAssembled(store, result.tree, 'apps/frontend/account.ts').toString(),
      'export const accountEmail = "ui";\n');
    assert.equal(readAssembled(store, result.tree, 'apps/backend/account.ts').toString(),
      'export function account() {\n  return { id: 2 };\n}\n');
    assert.equal(readAssembled(store, result.tree, 'README.md').toString(), '# fixture\ndocs change\n');
    // The aggregate keeps every synthetic commit, and the baseline, as ancestors.
    const ancestry = gitText(store, ['rev-list', result.commit]).split('\n');
    for (const c of commits) {
      assert.ok(ancestry.includes(c.commit), `${c.sessionId} commit must remain an ancestor`);
    }
    assert.ok(ancestry.includes(s.baseCommit), 'baseline must remain an ancestor');
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});

test('a conflict between the first and last participant is not masked by ordering', () => {
  const s = scenario3();
  try {
    // session.a and session.c touch the same line; session.b in the middle is disjoint.
    commitOnBranch(s.ui, 'agent/a', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 10 };\n}\n',
    }, 'a');
    commitOnBranch(s.api, 'agent/c', {
      'apps/backend/account.ts': 'export function account() {\n  return { id: 30 };\n}\n',
    }, 'c');
    applyWorking(s.docs, { 'README.md': '# fixture\nb\n' });

    const overlays = [
      capture(s.ui, 'session.a', s.baseCommit, 1),
      capture(s.docs, 'session.b', s.baseCommit, 1),
      capture(s.api, 'session.c', s.baseCommit, 1),
    ];
    const { result } = runAssembly(s.scratch, s.baseCommit, s.ui, overlays);
    assert.equal(result.status, 'conflict');
    assert.equal(result.failedAt, 'session.c');
    assert.deepEqual(result.mergedSoFar, ['session.a', 'session.b']);
    assert.deepEqual(result.conflicts, ['apps/backend/account.ts']);
  } finally { rmSync(s.scratch, { recursive: true, force: true }); }
});
