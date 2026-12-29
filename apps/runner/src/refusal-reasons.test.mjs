// A refusal's reason reaches the customer (room page and status). It must never hold a path of the
// server: not the work folder, the saved files, the trusted folder, the starting repository or the
// private store. Each of those folders gets a name here that would show. No container is started.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createParticipantRepo, commitOnBranch } from '../proof/fixtures.mjs';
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

/** A saved change whose list of files throws, naming a server folder, the `read`th time it is read. */
function breaksOn(s, read) {
  const change = snapshot(s);
  const { files } = change.manifest;
  let reads = 0;
  Object.defineProperty(change.manifest, 'files', { enumerable: true, get() {
    if ((reads += 1) === read) throw new Error(`cannot open ${s.folders.private}`);
    return files;
  } });
  return change;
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

/** Each way a check ends without being run, and where the operator must still find a path. */
const REFUSALS = {
  'a relative work folder': (s) => run(s, { privateRoot: 'srv-private' }),
  'a relative trusted folder': (s) => run(s, { trustedRoot: 'srv-trusted' }),
  'a relative starting repository': (s) => run(s, { baselineRepository: 'srv-baseline' }),
  'a short starting commit': (s) => run(s, { job: { baseCommit: 'abc' } }),
  'another image than the job pins': (s) => run(s, { job: { runnerImageDigest: `sha256:${'b'.repeat(64)}` } }),
  'another check than the job pins': (s) => run(s, { job: { checkProfileDigest: '0'.repeat(64) } }),
  'another image reference': (s) => run(s, { imageRef: path.join(s.folders.trusted, 'image') }),
  'an absolute path in the list of trusted files': (s) =>
    run(s, { trustedInventory: [{ path: path.join(s.folders.trusted, 'harness.mjs'), sha256: s.inventory[0].sha256 }] }),
  'a changed trusted file': (s) => {
    writeFileSync(path.join(s.folders.trusted, 'harness.mjs'), '// other\n');
    return run(s);
  },
  'a missing trusted file': (s) => {
    unlinkSync(path.join(s.folders.trusted, 'harness.mjs'));
    return run(s);
  },
  'something unlisted in the trusted folder': (s) => {
    writeFileSync(path.join(s.folders.trusted, 'extra.mjs'), '//\n');
    return run(s);
  },
  'no participant': (s) => run(s, { participants: [] }),
  'a participant twice': (s) => {
    const p = { sessionId: 'session.a', manifestHash: 'x', sequence: 1 };
    return run(s, { participants: [p, p] });
  },
  'a saved change for another revision': (s) =>
    run(s, { snapshots: [snapshot(s, 'src/a.ts', { edit: (m) => { m.specRevision = 2; } })] }),
  'a saved change nobody selected': (s) => run(s, { participants: [{ sessionId: 'z', manifestHash: 'x', sequence: 1 }] }),
  'a saved file that is missing': (s) => {
    const change = snapshot(s);
    unlinkSync(path.join(s.folders.blobs, change.manifest.files[0].sha256));
    return run(s, { snapshots: [change] });
  },
  'a saved file with other bytes': (s) => {
    const change = snapshot(s);
    writeFileSync(path.join(s.folders.blobs, change.manifest.files[0].sha256), 'other');
    return run(s, { snapshots: [change] });
  },
  'a saved file of another size': (s) => run(s, { snapshots: [snapshot(s, 'src/a.ts', { edit: (m) => { m.files[0].size = 9; } })] }),
  'a saved change with no list of files': (s) => {
    const change = snapshot(s);
    change.manifest.files = 7;
    return run(s, { snapshots: [change] });
  },
  // An error nobody foresaw, whose words name server folders.
  'an unforeseen error while the saved files are read': (s) => run(s, { snapshots: [breaksOn(s, 1)] }),
  'a saved change with a bad path': (s) => run(s, { snapshots: [snapshot(s, '../a')] }),
  'a participant who sent nothing': (s) => run(s, {
    participants: [...[snapshot(s)].map(({ manifest: m }) => (
      { sessionId: m.sessionId, manifestHash: m.manifestHash, sequence: 1 })), { sessionId: 'b', manifestHash: 'y', sequence: 1 }],
  }),
  'a candidate folder that already exists': (s) => {
    mkdirSync(path.join(s.folders.private, 'candidate-attempt-1'), { recursive: true });
    return run(s);
  },
  'a project with a submodule': (s) => {
    const inner = createParticipantRepo(path.join(s.folders.baseline, 'vendor'), { x: 'x\n' });
    assert.ok(inner.baseCommit);
    s.source.baseCommit = commitOnBranch(s.folders.baseline, 'main', {}, 'submodule');
    return run(s);
  },
  'a container Docker will not create': (s) => run(s, { containerRunner: () => ({
    started: false, exitCode: null, stdout: '', stderr: `invalid mount ${s.folders.private} ${s.folders.trusted}`,
    termination: 'create_failed', truncated: false, containerId: null, cleanupFailed: false,
  }) }),
};

describe('a refusal names no path of the server', () => {
  for (const [name, refusal] of Object.entries(REFUSALS)) {
    test(name, async () => {
      const result = await refusal(setUp());
      assert.equal(result.status, 'setup_required', result.setupReason ?? result.logs);
      assert.ok(result.setupReason.length > 0);
      assert.ok(!result.setupReason.includes(SCRATCH) && !/srv-/.test(result.setupReason), result.setupReason);
    });
  }

  test('what the reason leaves out is in the log the operator reads', async () => {
    for (const [name, expected] of [['a saved file that is missing', /srv-blobs/],
      ['a candidate folder that already exists', /srv-private/],
      ['a changed trusted file', /srv-trusted/]]) {
      assert.match((await REFUSALS[name](setUp())).logs, expected, name);
    }
  });
});

// A fake `docker` on PATH, so that the runner's own container stage runs without a daemon.
const BIN = path.join(SCRATCH, 'bin');
mkdirSync(BIN);
writeFileSync(path.join(BIN, 'docker'), `#!/bin/sh
case "$FAKE_DOCKER $1" in
  "daemon-down "*) echo "Cannot connect to the Docker daemon" >&2; exit 1 ;;
  "no-image image") echo "No such image" >&2; exit 1 ;;
  "disk-full create") echo "write /var/lib/docker: no space left on device" >&2; exit 1 ;;
  "bad-limits create") echo "range of CPUs is from 0.01 to 2.00" >&2; exit 125 ;;
  *" info") echo linux/arm64 ;;
  *" image") echo 'linux/arm64 {}' ;;
  *" create") echo abc123 ;;
  "no-node start") echo 'exec: "/usr/local/bin/node": stat /usr/local/bin/node: no such file or directory' >&2; exit 1 ;;
  "no-node inspect") echo "created 127 false" ;;
esac
`, { mode: 0o755 });

async function withDocker(mode) {
  const before = process.env.PATH;
  process.env.PATH = `${BIN}:${before}`;
  process.env.FAKE_DOCKER = mode;
  try {
    return await run(setUp(), { containerRunner: undefined });
  } finally {
    process.env.PATH = before;
  }
}

/** Thrown, the run is recorded nowhere and tried again; a returned refusal is stored for good. */
describe('a fault of the server is thrown, not stored as the result', () => {
  const FAULTS = {
    'a starting repository that cannot be read': [(s) =>
      run(s, { baselineRepository: `${s.folders.baseline}-gone` }), /srv-baseline-gone/],
    'a starting commit that is not there': [(s) =>
      run(s, { job: { baseCommit: 'c'.repeat(40) }, snapshots: [] }), /starting repository/],
    'a saved file the server may not read': [(s) => {
      const change = snapshot(s);
      chmodSync(path.join(s.folders.blobs, change.manifest.files[0].sha256), 0o000);
      return run(s, { snapshots: [change] });
    }, /EACCES/],
    'a saved change the server cannot store': [(s) => {
      // Git's index for the first participant cannot be written where a folder stands.
      mkdirSync(path.join(s.folders.private, 'admit-0.index'), { recursive: true });
      return run(s);
    }, /could not be stored/],
    'an unforeseen error while the change is stored': [(s) =>
      run(s, { snapshots: [breaksOn(s, 2)] }), /could not be stored/],
    'a candidate folder that cannot be made': [(s) => run(s, { attemptId: 'x'.repeat(300) }), /ENAMETOOLONG/],
  };
  for (const [name, [fault, words]] of Object.entries(FAULTS)) {
    test(name, async () => {
      await assert.rejects(fault(setUp()), words);
    });
  }

  test('Docker not answering, or without space', async () => {
    await assert.rejects(withDocker('daemon-down'), /Docker/);
    await assert.rejects(withDocker('disk-full'), /no space left/);
  });

  test('an image that is not loaded, or limits Docker refuses, stay with the operator', async () => {
    for (const mode of ['no-image', 'bad-limits']) {
      assert.equal((await withDocker(mode)).status, 'setup_required', mode);
    }
  });

  test('an image without Node says so', async () => {
    const result = await withDocker('no-node');
    assert.equal(result.status, 'incomplete');
    assert.match(result.setupReason ?? '', /Node.*\/usr\/local\/bin\/node/);
  });
});
