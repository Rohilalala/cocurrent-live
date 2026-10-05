// Behavioural isolation probes for the REAL demo runner container (CC-006).
//
// Opt-in, outside the default `src/*.test.mjs` glob because it needs Docker:
//   node --test apps/runner/src/container-isolation.docker.mjs
// Running it IS the opt-in, so a missing Docker daemon or pinned image FAILS the
// suite; nothing here skips.
//
// argv/inspect assertions only prove what was requested. Here a synthetic trusted
// harness runs inside the container through runDemoCandidate and reports what it
// can actually do; the host then asserts on those facts. Every secret is a
// synthetic canary generated per run. Containers are named cc-demo-cc006-*.
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { DEMO_NODE_IMAGES, demoCheckProfileDigest, demoFixtureDigest, runDemoCandidate } from './demo-runner.ts';

const CANARY = `cc006-synthetic-${randomBytes(12).toString('hex')}`;
// The docker CLI the runner spawns inherits this process's environment; the
// container must not.
process.env.CC006_SYNTHETIC_TOKEN = CANARY;

const MEMORY_BYTES = 128 * 1024 * 1024;
const PIDS = 64;
const IDS = { projectId: 'proj.cc006', epochId: 'epoch.cc006' };

/** Runs inside the container as the fixed trusted harness; prints one facts line. */
const PROBE = String.raw`import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';

const cfg = JSON.parse(readFileSync('/candidate/probe.json', 'utf8'));
if (cfg.mode === 'spin') {
  spawn('/bin/sleep', ['1000'], { detached: true, stdio: 'ignore' }).unref();
  for (;;) {}
}
const attempt = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code ?? String(e); } };
const settle = (p, ms) => Promise.race([p.then(() => 'ok', (e) => e.code ?? String(e)),
  new Promise((r) => setTimeout(() => r('timeout'), ms))]);
const cgroup = (n) => { try { return readFileSync('/sys/fs/cgroup/' + n, 'utf8').trim(); } catch (e) { return e.code; } };
const status = readFileSync('/proc/self/status', 'utf8');
const facts = {
  uid: process.getuid(), gid: process.getgid(),
  capEff: /CapEff:\s*(\S+)/.exec(status)[1], noNewPrivs: /NoNewPrivs:\s*(\S+)/.exec(status)[1],
  interfaces: Object.keys(os.networkInterfaces()).sort(),
  tcp: await settle(new Promise((ok, fail) => {
    const s = net.connect({ host: '1.1.1.1', port: 53 });
    s.once('connect', () => { s.destroy(); ok(); }); s.once('error', fail);
  }), 3000),
  dns: await settle(dns.lookup('example.com'), 3000),
  writes: Object.fromEntries(['/cc006-probe', '/etc/cc006-probe', '/candidate/cc006-probe',
    '/checks/cc006-probe', '/tmp/cc006-probe'].map((p) => [p, attempt(() => writeFileSync(p, 'x'))])),
  mounts: readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((l) => {
    const f = l.split(' ');
    return { point: f[4], options: f[5], fstype: f[f.indexOf('-') + 1] };
  }),
  dockerSocket: existsSync('/var/run/docker.sock') || existsSync('/run/docker.sock'),
  hostCanary: attempt(() => readFileSync(cfg.hostCanaryPath)),
  env: process.env,
  cgroup: { memoryMax: cgroup('memory.max'), swapMax: cgroup('memory.swap.max'),
    pidsMax: cgroup('pids.max'), cpuMax: cgroup('cpu.max') },
};
const hog = spawnSync(process.execPath, ['-e',
  'const a = []; for (let i = 0; i < ' + cfg.hogMiB + '; i++) a.push(Buffer.alloc(1 << 20, 1));'],
  { timeout: 5000, stdio: 'ignore' });
facts.memoryHog = { status: hog.status, signal: hog.signal, error: hog.error?.code ?? null };
const kids = [];
let pidsError = null;
for (let i = 0; i < cfg.pids + 16 && pidsError === null; i++) {
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  pidsError = await new Promise((r) => { child.once('spawn', () => r(null)); child.once('error', (e) => r(e.code)); });
  if (pidsError === null) kids.push(child);
}
for (const k of kids) k.kill('SIGKILL');
facts.pids = { spawned: kids.length, error: pidsError };
console.log('CC006-FACTS ' + JSON.stringify(facts));
`;

let platform;
let image;

before(() => {
  const info = spawnSync('docker', ['info', '--format', '{{.OSType}}/{{.Architecture}}'], { encoding: 'utf8' });
  assert.equal(info.status, 0, `Docker is required for this opt-in suite and is unavailable: ${info.error?.message ?? info.stderr}`);
  platform = info.stdout.trim().replace(/\/aarch64$/, '/arm64').replace(/\/x86_64$/, '/amd64');
  assert.ok(Object.hasOwn(DEMO_NODE_IMAGES, platform), `unsupported Docker platform ${platform}`);
  image = `node@${DEMO_NODE_IMAGES[platform]}`;
  assert.equal(spawnSync('docker', ['image', 'inspect', image]).status, 0,
    `pinned image ${image} is not present locally; the runner uses --pull never (docker pull ${image})`);
});

let counter = 0;
/** Facts from the probe run, shared with the known-gap check below. */
let observed = null;

/** One synthetic scenario: probe harness as the trusted root, config as the candidate. */
function scenario(config, limits = {}) {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc006-iso-')));
  const hostCanaryPath = path.join(scratch, 'host-secret.txt');
  writeFileSync(hostCanaryPath, CANARY);

  const trustedRoot = path.join(scratch, 'trusted');
  mkdirSync(path.join(trustedRoot, 'trusted-check/harness'), { recursive: true });
  writeFileSync(path.join(trustedRoot, 'trusted-check/harness/run-check.mjs'), PROBE);
  const trustedInventory = [{ path: 'trusted-check/harness/run-check.mjs', sha256: sha256Hex(Buffer.from(PROBE)) }];

  const profile = {
    schemaVersion: '0.2.0', profileId: 'profile.cc006.isolation',
    runnerImageDigest: DEMO_NODE_IMAGES[platform], fixtureDigest: demoFixtureDigest(trustedInventory),
    commands: [{
      checkId: 'check.email', executable: '/usr/local/bin/node',
      argv: ['/checks/trusted-check/harness/run-check.mjs', '--candidate', '/candidate'],
      cwd: '.', acceptanceIds: ['ac.email'],
    }],
    limits: {
      platform, timeoutMs: 10_000, maxOutputBytes: 65_536, memoryBytes: MEMORY_BYTES, cpus: 1, pids: PIDS,
      tmpfsBytes: 1_048_576, network: 'none', user: '1000:1000', readOnlyRootfs: 'true',
      candidateMount: 'read-only', trustedMount: 'read-only', capDrop: 'ALL', noNewPrivileges: 'true', ...limits,
    },
  };

  const src = createParticipantRepo(path.join(scratch, 'baseline'), { 'README.md': 'cc006\n' });
  const bytes = Buffer.from(JSON.stringify({ hostCanaryPath, hogMiB: 3 * MEMORY_BYTES / 2 ** 20, pids: PIDS, ...config }));
  const blobsDir = path.join(scratch, 'blobs');
  mkdirSync(blobsDir);
  writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
  const manifest = {
    protocolVersion: '0.2.0', ...IDS, sessionId: 'session.cc006', baseCommit: src.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '',
    files: [{ path: 'probe.json', operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' }],
  };
  manifest.manifestHash = manifestHash(manifest);

  const attemptId = `cc006-${process.pid}-${counter += 1}`;
  return {
    scratch, attemptId, profile,
    run: (signal) => runDemoCandidate({
      job: {
        policyVersion: '0.2.0', ...IDS, baseCommit: src.baseCommit, specRevision: 1,
        checkProfileDigest: demoCheckProfileDigest(profile), runnerImageDigest: profile.runnerImageDigest,
        imageIdentityKind: 'registry-manifest',
        participants: [{ sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: 1 }],
      },
      attemptId, snapshots: [{ manifest, blobsDir }], baselineRepository: src.repoPath,
      privateRoot: path.join(scratch, 'private'), trustedRoot, profile, imageRef: image, trustedInventory, signal,
    }),
  };
}

const containersNamed = (attemptId) => spawnSync('docker', ['ps', '-aq', '--filter', `name=cc-demo-${attemptId}`],
  { encoding: 'utf8' }).stdout.trim();
/** Live child processes of this test process (pgrep never lists itself). */
const children = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.trim();

function assertNoOrphans(attemptId) {
  assert.equal(containersNamed(attemptId), '', `containers for ${attemptId} survived`);
  assert.equal(children(), '', 'a docker CLI or other child process of this suite survived');
}

describe('container isolation, observed from inside the real container', () => {
  test('network, filesystem, mounts, credentials and resource limits hold', async () => {
    const s = scenario({ mode: 'probe' });
    try {
      const result = await s.run();
      assert.equal(result.status, 'passed', `probe harness did not complete: ${result.setupReason ?? result.logs}`);
      assert.ok(!result.logs.includes(CANARY), 'a synthetic host secret reached the container');
      const line = result.logs.split('\n').find((l) => l.startsWith('CC006-FACTS '));
      assert.ok(line, `no facts line in logs: ${result.logs.slice(0, 500)}`);
      const facts = JSON.parse(line.slice('CC006-FACTS '.length));
      observed = facts;
      console.log(`# cc006 observed: ${JSON.stringify({ ...facts, env: Object.keys(facts.env), mounts: facts.mounts.length })}`);

      // Identity and privilege.
      assert.equal(facts.uid, 1000);
      assert.equal(facts.gid, 1000);
      assert.equal(facts.capEff, '0000000000000000', 'no effective capability may remain');
      assert.equal(facts.noNewPrivs, '1');

      // Network: loopback only, and nothing outbound connects or resolves.
      assert.deepEqual(facts.interfaces, ['lo']);
      assert.notEqual(facts.tcp, 'ok', 'an outbound TCP connection succeeded');
      assert.notEqual(facts.dns, 'ok', 'a DNS lookup succeeded');

      // Read-only rootfs and mounts; only the bounded tmpfs is writable.
      for (const p of ['/cc006-probe', '/etc/cc006-probe', '/candidate/cc006-probe', '/checks/cc006-probe']) {
        assert.equal(facts.writes[p], 'EROFS', `${p} must be on a read-only mount, saw ${facts.writes[p]}`);
      }
      assert.equal(facts.writes['/tmp/cc006-probe'], 'ok', 'the scratch tmpfs is the positive control');
      const mount = (point) => facts.mounts.find((m) => m.point === point);
      for (const point of ['/', '/candidate', '/checks']) {
        assert.match(mount(point)?.options ?? '', /^ro(,|$)/, `${point} must be mounted read-only`);
      }
      assert.equal(mount('/tmp')?.fstype, 'tmpfs');
      for (const flag of ['nosuid', 'nodev', 'noexec']) assert.ok(mount('/tmp').options.split(',').includes(flag), `/tmp lacks ${flag}`);

      // No host mounts beyond the two read-only inputs and Docker's own plumbing.
      const allowed = new Set(['/', '/candidate', '/checks', '/tmp', '/etc/resolv.conf', '/etc/hostname', '/etc/hosts']);
      const unexpected = facts.mounts.map((m) => m.point)
        .filter((p) => !allowed.has(p) && !/^\/(proc|dev|sys)(\/|$)/.test(p));
      assert.deepEqual(unexpected, [], 'unexpected mounts inside the container');
      assert.equal(facts.dockerSocket, false, 'the Docker socket must never be reachable');
      assert.equal(facts.hostCanary, 'ENOENT', 'a host file outside the mounts was readable');
      assert.ok(!Object.keys(facts.env).some((k) => k.startsWith('CC006')), 'host environment leaked');

      // Resource limits: configured in the cgroup AND enforced on a real child.
      assert.equal(facts.cgroup.memoryMax, String(MEMORY_BYTES));
      assert.equal(facts.cgroup.pidsMax, String(PIDS));
      assert.equal(facts.cgroup.cpuMax, '100000 100000');
      assert.equal(facts.memoryHog.signal, 'SIGKILL',
        `a child touching 3x the memory limit was not OOM-killed: ${JSON.stringify(facts.memoryHog)} (swap.max ${facts.cgroup.swapMax})`);
      assert.equal(facts.pids.error, 'EAGAIN', `the pids limit did not refuse a fork: ${JSON.stringify(facts.pids)}`);
      assert.ok(facts.pids.spawned < PIDS, `spawned ${facts.pids.spawned} children under a ${PIDS} pids limit`);

      assertNoOrphans(s.attemptId);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  // KNOWN GAP, reported not papered over: the runner passes --memory but no
  // --memory-swap, so Docker grants swap equal to the limit and a candidate can
  // hold up to 2x memoryBytes. Fixing it is a demo-runner.ts change (--memory-swap
  // equal to --memory); until then this runs and is reported as TODO.
  test('memoryBytes bounds total memory, swap included', {
    todo: 'demo-runner sets no --memory-swap; observed memory.swap.max equals memoryBytes',
  }, () => {
    assert.ok(observed, 'the probe run did not produce facts');
    assert.equal(observed.cgroup.swapMax, '0');
  });

  test('a deadline kills a spinning harness and its detached child, leaving no orphan', async () => {
    const s = scenario({ mode: 'spin' }, { timeoutMs: 2000 });
    try {
      const started = Date.now();
      const result = await s.run();
      const elapsed = Date.now() - started;
      assert.equal(result.status, 'incomplete');
      assert.equal(result.checks[0]?.termination, 'timeout');
      assert.ok(elapsed < 2000 + 30_000, `deadline enforcement took ${elapsed} ms`);
      assertNoOrphans(s.attemptId);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a mid-run cancellation removes the running container, leaving no orphan', async () => {
    const s = scenario({ mode: 'spin' });
    try {
      const controller = new AbortController();
      let seen = false;
      const watch = setInterval(() => {
        if (!seen && containersNamed(s.attemptId) !== '') { seen = true; controller.abort(); }
      }, 50);
      const backstop = setTimeout(() => controller.abort(), 20_000);
      const result = await s.run(controller.signal);
      clearInterval(watch); clearTimeout(backstop);
      assert.ok(seen, 'the container was never observed running');
      assert.equal(result.status, 'cancelled');
      assertNoOrphans(s.attemptId);
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
