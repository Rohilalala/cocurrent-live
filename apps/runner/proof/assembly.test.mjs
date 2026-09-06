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
function runAssembly(scratch, baseCommit, sourceRepo, overlays) {
  const store = createPrivateStore(path.join(scratch, 'private-store.git'));
  importBaseline(store, sourceRepo, 'refs/heads/main', baseCommit);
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
  for (const bad of ['/etc/passwd', '../escape.ts', 'a/../../b.ts', 'a\\b.ts', 'a\0b', '.git/config', '']) {
    assert.throws(() => validatePath(bad), /path|rejected|segment/i, `should reject ${JSON.stringify(bad)}`);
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
