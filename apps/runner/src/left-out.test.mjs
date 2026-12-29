// A save may go without a file it could not send (Snapshot `unsupported`). The check then ran on an
// older version of it, or without it: never a pass, unless check.json says it needs no checking or
// the check's own protected file stands there. No container is started.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { demoCheckProfileDigest, demoFixtureDigest, runDemoCandidate } from './demo-runner.ts';

const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'reasons-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
const IMAGE = `sha256:${'a'.repeat(64)}`;
let counter = 0;

/** A check that would pass, in folders that show if a reason names them. */
function setUp() {
  const dir = path.join(SCRATCH, `case-${counter += 1}`);
  const folders = Object.fromEntries(['srv-private', 'srv-blobs', 'srv-trusted', 'srv-baseline']
    .map((name) => [name.slice(4), path.join(dir, name)]));
  mkdirSync(folders.trusted, { recursive: true });
  mkdirSync(folders.blobs, { recursive: true });
  writeFileSync(path.join(folders.trusted, 'harness.mjs'), '//\n');
  const inventory = [{ path: 'harness.mjs', sha256: sha256Hex(Buffer.from('//\n')) }];
  const source = createParticipantRepo(folders.baseline, { 'src/a.ts': 'a\n' });
  const profile = {
    schemaVersion: '0.2.0', profileId: 'profile.shop', runnerImageDigest: IMAGE,
    fixtureDigest: demoFixtureDigest(inventory),
    commands: [{ checkId: 'check.shop', executable: '/usr/local/bin/node',
      argv: ['/checks/harness.mjs', '--candidate', '/candidate'], cwd: '.', acceptanceIds: ['ac.cart'] }],
    limits: {
      platform: 'linux/arm64', timeoutMs: 1000, maxOutputBytes: 4096, memoryBytes: 6_291_456, cpus: 1,
      pids: 16, tmpfsBytes: 4096, network: 'none', user: '1000:1000', readOnlyRootfs: 'true',
      candidateMount: 'read-only', trustedMount: 'read-only', capDrop: 'ALL', noNewPrivileges: 'true',
    },
  };
  return { dir, folders, inventory, source, profile };
}

function snapshot(s, name = 'src/a.ts', { content = 'b\n', sessionId = 'session.a', edit = () => {} } = {}) {
  const bytes = Buffer.from(content);
  writeFileSync(path.join(s.folders.blobs, sha256Hex(bytes)), bytes);
  const manifest = {
    protocolVersion: '0.2.0', projectId: 'proj.shop', epochId: 'epoch.1', sessionId,
    baseCommit: s.source.baseCommit, sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [{ path: name, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' }],
  };
  edit(manifest);
  manifest.manifestHash = manifestHash(manifest);
  return { manifest, blobsDir: s.folders.blobs };
}

/** `over.job` changes the job after it is built from the snapshots; the rest replaces options. */
function run(s, { snapshots = [snapshot(s)], job = {}, participants, ...over } = {}) {
  return runDemoCandidate({
    job: {
      policyVersion: '0.2.0', projectId: 'proj.shop', epochId: 'epoch.1', baseCommit: s.source.baseCommit,
      specRevision: 1, checkProfileDigest: demoCheckProfileDigest(over.profile ?? s.profile),
      runnerImageDigest: IMAGE, imageIdentityKind: 'registry-manifest',
      participants: participants ?? snapshots.map(({ manifest }) =>
        ({ sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: manifest.sequence })),
      ...job,
    },
    attemptId: 'attempt-1', snapshots, baselineRepository: s.folders.baseline, privateRoot: s.folders.private,
    trustedRoot: s.folders.trusted, trustedInventory: s.inventory, profile: s.profile, imageRef: `check@${IMAGE}`,
    containerRunner: () => ({ started: true, exitCode: 0, stdout: '', stderr: '', termination: null,
      truncated: false, containerId: 'fake', cleanupFailed: false }),
    ...over,
  });
}

/** The check of setUp() with a check.json over `src`, `docs` needing no checking. */
function withCheckFile(s) {
  const files = {
    'check.json': JSON.stringify({ candidate: ['src'], ignored: ['docs'],
      commands: [{ name: 'tests', run: ['node', '--test'], exitCodeIsEnough: true }] }),
    'protected/src/guard.test.mjs': '//\n',
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(s.folders.trusted, name)), { recursive: true });
    writeFileSync(path.join(s.folders.trusted, name), content);
    s.inventory.push({ path: name, sha256: sha256Hex(Buffer.from(content)) });
  }
  s.profile.fixtureDigest = demoFixtureDigest(s.inventory);
  return s;
}
const without = (s, unsupported, extra = {}) =>
  snapshot(s, 'src/a.ts', { edit: (m) => Object.assign(m, { unsupported, ...extra }) });
const names = (list) => list?.paths.map((entry) => `${entry.path} ${entry.why ?? ''}`.trim());

describe('a check of saves that went without a file', () => {
  for (const [label, prepare] of [['with no check.json', (s) => s], ['with a check.json', withCheckFile]]) {
    test(`${label}: it is incomplete and names the file and why`, async () => {
      const s = prepare(setUp());
      const result = await run(s, { snapshots: [without(s, [{ path: 'src/logo.png', reason: 'binary' }])] });
      assert.equal(result.status, 'incomplete', result.logs);
      assert.deepEqual(names(result.leftOut), ['src/logo.png binary']);
      assert.match(result.reason, /without every saved file/);
    });

    test(`${label}: files no save names are counted and keep it incomplete`, async () => {
      const s = prepare(setUp());
      const result = await run(s, { snapshots: [without(s,
        [{ path: 'docs/a.png', reason: 'binary' }], { unsupportedMore: 3 })] });
      assert.equal(result.status, 'incomplete', result.logs);
      assert.equal(result.leftOut.count, label === 'with a check.json' ? 3 : 4);
    });
  }

  test('one that needs no checking, or that the check has its own file for, still passes', async () => {
    const s = withCheckFile(setUp());
    const result = await run(s, { snapshots: [without(s, [
      { path: 'docs/shot.png', reason: 'binary' }, { path: 'src/guard.test.mjs', reason: 'file_too_large' }])] });
    assert.equal(result.status, 'passed', result.reason ?? result.logs);
    assert.equal(result.leftOut, undefined);
    assert.deepEqual(names(result.replaced), ['src/guard.test.mjs file_too_large']);
  });
});
