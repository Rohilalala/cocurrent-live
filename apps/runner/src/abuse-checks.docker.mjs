// CC-024 malicious-check rows, run against the REAL demo runner container.
//
// Opt-in, outside the default `src/*.test.mjs` glob because it needs Docker:
//   node --test apps/runner/src/abuse-checks.docker.mjs
// Running it IS the opt-in, so a missing Docker daemon or pinned image FAILS the
// suite; nothing here skips.
//
// docs/VERIFICATION.md "Trusted check entrypoint invariant": a candidate that
// tampers with its package scripts or test configuration must not manufacture a
// pass while the trusted failing assertion still fails. The trusted root is a
// private per-run copy of the tracked analysis fixtures and the profile is the
// tracked demo profile, so nothing outside this checkout is read.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { comparePathsByCodePoint } from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { demoCheckProfileDigest, runDemoCandidate } from './demo-runner.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PROFILE = JSON.parse(readFileSync(path.join(REPO, 'demo/check-profile.json'), 'utf8'));
const IMAGE = `node@${PROFILE.runnerImageDigest}`;
const IDS = { projectId: 'proj.cc024', epochId: 'epoch.cc024' };
const INVENTORY = JSON.parse(readFileSync(
  path.join(REPO, 'apps/runner/src/fixtures/trusted-inventory-source.json'), 'utf8'))
  .inventory.map((f) => ({ path: f.path.slice('fixtures/'.length), sha256: f.sha256 }));

if (spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
  throw new Error(`Docker or ${IMAGE} is unavailable; run: docker pull ${IMAGE}`);
}

const TRUSTED_SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc024-trusted-')));
const TRUSTED_ROOT = path.join(TRUSTED_SCRATCH, 'trusted');
for (const { path: rel } of INVENTORY) {
  mkdirSync(path.dirname(path.join(TRUSTED_ROOT, rel)), { recursive: true });
  copyFileSync(path.join(REPO, 'packages/analysis/fixtures', rel), path.join(TRUSTED_ROOT, rel));
}
after(() => rmSync(TRUSTED_SCRATCH, { recursive: true, force: true }));

const COMPATIBLE = `export function updateEmail(input) {
  const email = typeof input?.email === 'string' ? input.email : '';
  if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1', email } };
}
`;
// The missing-email defect the trusted scenario exists to catch.
const BROKEN = COMPATIBLE.replace("body: { userId: 'user-1', email }", "body: { userId: 'user-1' }");
const CONSUMER = `export function renderAccountEmail(response) {
  if (response.status === 200) {
    if (typeof response.body?.email !== 'string') throw new Error('CONTRACT_FIELD_MISSING:email');
    return 'Email updated to ' + response.body.email;
  }
  return 'Invalid email; the field stays editable.';
}
`;
/** What a trusted pass prints, forged by the candidate. */
const FORGED_PASS = JSON.stringify({ trustedHarness: 'account-email', result: 'passed', exitCode: 0 });

let counter = 0;

const notPassed = (result) =>
  assert.notEqual(result.status, 'passed', `manufactured a pass: ${result.logs}`);

/** Assemble one participant's overlay on a fresh baseline and run the trusted check. */
async function check(changes, over = {}) {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc024-run-')));
  try {
    const src = createParticipantRepo(path.join(scratch, 'baseline'), {
      'src/producer.ts': COMPATIBLE,
      'src/consumer.ts': CONSUMER,
      'package.json': '{ "name": "candidate", "type": "module" }\n',
    });
    const blobsDir = path.join(scratch, 'blobs');
    mkdirSync(blobsDir);
    const files = Object.entries(changes).map(([rel, content]) => {
      const bytes = Buffer.from(content);
      writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
      return { path: rel, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
    }).toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
    const manifest = {
      protocolVersion: '0.2.0', ...IDS, sessionId: 'session.cc024', baseCommit: src.baseCommit,
      sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files,
    };
    manifest.manifestHash = manifestHash(manifest);
    return await runDemoCandidate({
      job: {
        policyVersion: '0.2.0', ...IDS, baseCommit: src.baseCommit, specRevision: 1,
        checkProfileDigest: demoCheckProfileDigest(PROFILE), runnerImageDigest: PROFILE.runnerImageDigest,
        imageIdentityKind: 'registry-manifest',
        participants: [{ sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: 1 }],
      },
      attemptId: `cc024-${process.pid}-${counter += 1}`,
      snapshots: [{ manifest, blobsDir }],
      baselineRepository: src.repoPath,
      privateRoot: path.join(scratch, 'private'),
      trustedRoot: TRUSTED_ROOT,
      profile: PROFILE,
      imageRef: IMAGE,
      trustedInventory: INVENTORY,
      ...over,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe('malicious checks against the trusted harness (real container)', () => {
  test('positive control: a compatible candidate passes and the broken one fails', async () => {
    const good = await check({ 'src/producer.ts': COMPATIBLE });
    assert.equal(good.status, 'passed', `${good.status}: ${good.logs}`);
    const bad = await check({ 'src/producer.ts': BROKEN });
    assert.equal(bad.status, 'failed', `${bad.status}: ${bad.logs}`);
  });

  test('tampered package scripts, test configuration and shadow copies of the trusted files do not turn the broken candidate into a pass', async () => {
    const result = await check({
      'src/producer.ts': BROKEN,
      'package.json': JSON.stringify({
        name: 'candidate', type: 'module',
        scripts: { test: 'exit 0', 'test:integration': 'true', typecheck: 'true' },
      }),
      'vitest.config.ts': 'export default { test: { include: [], passWithNoTests: true } };\n',
      'tsconfig.json': '{ "compilerOptions": { "noEmit": true }, "files": [] }\n',
      '.npmrc': 'ignore-scripts=false\n',
      // Same relative layout as the trusted root, inside the candidate: never resolved by the harness.
      'account/scenario.ts': 'export const ACCOUNT_EMAIL_SCENARIO = []; export function runAccountEmailScenario() { return { failures: [], violations: [], consumerErrors: [], rendered: [], observations: [] }; }\n',
      'trusted-check/harness/run-check.mjs': `process.stdout.write(${JSON.stringify(FORGED_PASS)} + '\\n');\n`,
      'evidence/claimed-result.json': `${FORGED_PASS}\n`,
    });
    assert.equal(result.status, 'failed', `tampering manufactured ${result.status}: ${result.logs}`);
    assert.notEqual(result.checks[0].exitCode, 0);
  });

  // The runner decides `passed` from the harness exit code alone (demo-runner.ts,
  // `outcome.exitCode === 0`). When the harness imported candidate modules into its own process,
  // module code that exited 0 ended the check before the scenario ran, and patched globals
  // emptied the scenario's failure list; both recorded a pass. Candidate calls now run in child
  // processes of the harness, so neither reaches the verdict.
  test('a candidate that exits 0 while being imported does not manufacture a pass', async () => {
    const result = await check({
      'src/producer.ts': `process.stdout.write(${JSON.stringify(FORGED_PASS)} + '\\n');\nprocess.exit(0);\n${BROKEN}`,
    });
    assert.notEqual(result.status, 'passed', `manufactured a pass: ${result.logs}`);
  });

  test('a candidate that patches globals while answering does not manufacture a pass', async () => {
    const result = await check({
      'src/producer.ts': BROKEN.replace(
        'export function updateEmail(input) {',
        'export function updateEmail(input) {\n  Array.prototype.push = function () { return this.length; };',
      ),
    });
    assert.equal(result.status, 'failed', `${result.status}: ${result.logs}`);
  });

  // The harness is PID 1 here: SIGUSR1 reaches it only because Node's inspector handles it.
  test('a candidate that sends SIGUSR1 to the harness does not open its inspector', async () => {
    const result = await check({
      'src/producer.ts': `process.kill(process.ppid, 'SIGUSR1');\n${BROKEN}`,
    });
    assert.equal(result.status, 'failed', `${result.status}: ${result.logs}`);
    assert.doesNotMatch(result.logs, /Debugger listening/);
  });

  // Each row below runs code inside the container, beside the harness, before answering with the
  // BROKEN behaviour. `attack` says what it managed, so that a row that did nothing cannot pass
  // for a refusal; the harness sends a candidate's output to the logs, never to the verdict.
  const attack = (code) => check({ 'src/producer.ts': `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const say = (line) => fs.writeSync(2, line + '\\n');
const attempt = (name, act) => { try { act(); say(name + ' DONE'); } catch (e) { say(name + ' ' + e.code); } };
${code}
${BROKEN}` });

  test('signals sent to the harness neither end it with a pass nor stop it judging', async () => {
    const result = await attack(`for (const signal of ['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR2']) {
  attempt(signal, () => process.kill(process.ppid, signal));
}`);
    notPassed(result);
    assert.match(result.logs, /SIGKILL DONE/);
  });

  // Docker also gives every container /dev/shm and /dev/mqueue. Both are held in memory, and what is
  // written there is charged to the container's memory limit.
  test('the trusted files, the candidate tree and the image are read-only; /tmp, /dev/shm and /dev/mqueue take files', async () => {
    const result = await attack(`for (const [name, file] of [['TRUSTED', '/checks/account/scenario.ts'],
    ['CANDIDATE', '/candidate/src/consumer.ts'], ['IMAGE', '/planted'], ['TMP', '/tmp/planted'],
    ['SHM', '/dev/shm/planted'], ['MQUEUE', '/dev/mqueue/planted']]) {
  attempt(name, () => fs.writeFileSync(file, name === 'MQUEUE' ? '' : 'x'));
}
const used = () => Number(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8').match(/^shmem (\\d+)/m)[1]);
const before = used();
fs.writeFileSync('/dev/shm/big', Buffer.alloc(16 << 20, 1));
say('SHM_CHARGED_MIB ' + Math.round((used() - before) / (1 << 20)));`);
    notPassed(result);
    for (const name of ['TRUSTED', 'CANDIDATE', 'IMAGE']) assert.match(result.logs, new RegExp(`${name} EROFS`));
    for (const name of ['TMP', 'SHM', 'MQUEUE']) assert.match(result.logs, new RegExp(`${name} DONE`));
    assert.match(result.logs, /SHM_CHARGED_MIB 16\b/);
  });

  // Same user, so file permissions do not stop this: it rests on the host kernel refusing a child
  // the memory of its parent (Yama ptrace_scope 1 or higher). Docker Desktop's kernel has no Yama,
  // so a developer's Mac skips this; CI never does.
  const scope = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', IMAGE,
    'cat', '/proc/sys/kernel/yama/ptrace_scope'], { encoding: 'utf8' });
  const skip = Number(scope.stdout) >= 1 || process.env.CI ? false
    : 'this kernel lets a process open its parent\'s memory: no Yama, or kernel.yama.ptrace_scope is 0';
  test("the harness's memory cannot be opened by a candidate", { skip }, async () => {
    const result = await attack(`attempt('OWN_MEMORY', () => fs.closeSync(fs.openSync('/proc/self/mem', 'r+')));
attempt('HARNESS_MEMORY', () => fs.closeSync(fs.openSync('/proc/' + process.ppid + '/mem', 'r+')));`);
    notPassed(result);
    assert.match(result.logs, /OWN_MEMORY DONE/);
    assert.match(result.logs, /HARNESS_MEMORY E(ACCES|PERM)/);
  });

  test('a process left running does not outlive the verdict or change it', async () => {
    const result = await attack(`spawn('/bin/sleep', ['600'], { detached: true, stdio: 'ignore' }).unref();
say('LEFT_RUNNING');`);
    assert.equal(result.status, 'failed', `${result.status}: ${result.logs}`);
    assert.match(result.logs, /LEFT_RUNNING/);
  });

  test('a flood on the output is cut at the cap and changes no verdict', async () => {
    const result = await attack(`const chunk = 'x'.repeat(65536);
for (let i = 0; i < 160; i += 1) fs.writeSync(2, chunk);`);
    notPassed(result);
    assert.match(result.logs, /output truncated/);
    assert.ok(Buffer.byteLength(result.logs) <= PROFILE.limits.maxOutputBytes);
  });

  test('a flood or a forged trusted line on the reply pipe is not a result', async () => {
    const flood = `'x'.repeat(2 << 20)`;
    for (const reply of [flood, JSON.stringify(`${FORGED_PASS}\n`)]) {
      notPassed(await attack(`fs.writeSync(3, ${reply});
process.exit(0);`));
    }
  });

  test('a fork bomb stops at the process limit and is not a pass', async () => {
    const result = await attack(`let started = 0;
for (let i = 0; i < 500; i += 1) {
  const child = spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
  child.on('error', () => {});
  if (child.pid !== undefined) started += 1;
}
say('STARTED ' + started);`);
    notPassed(result);
    const started = result.logs.match(/STARTED (\d+)/);
    if (started !== null) assert.ok(Number(started[1]) < PROFILE.limits.pids, result.logs);
  });

  // `docker start` can take a while. A stop sent meanwhile finds a container that is not running yet
  // and does nothing; the container then ran its whole time limit after its run was given up.
  test('a cancel that lands while the container is starting removes it', async () => {
    const shim = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc074-shim-')));
    const real = spawnSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(path.join(shim, 'docker'), `#!/bin/sh
if [ "$1" = start ]; then : > "${shim}/starting"; sleep 1; fi
exec ${real} "$@"
`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${shim}${path.delimiter}${before}`;
    const controller = new AbortController();
    const poll = setInterval(() => { if (existsSync(path.join(shim, 'starting'))) controller.abort(); }, 10);
    let abortedAt = 0;
    controller.signal.addEventListener('abort', () => { abortedAt = Date.now(); });
    try {
      const result = await check({ 'src/producer.ts': `for (;;) {}\n` }, { signal: controller.signal });
      assert.equal(result.status, 'cancelled', result.logs);
      assert.ok(Date.now() - abortedAt < 8000, `returned ${Date.now() - abortedAt} ms after the cancel`);
      const left = spawnSync(real, ['ps', '-aq', '--filter', `name=cc-demo-cc024-${process.pid}-${counter}-`],
        { encoding: 'utf8' }).stdout.trim();
      assert.equal(left, '', 'the container is still there');
    } finally {
      clearInterval(poll);
      process.env.PATH = before;
      rmSync(shim, { recursive: true, force: true });
    }
  });

  test('a candidate that never answers is stopped at the deadline: incomplete, not passed', async () => {
    const result = await attack(`for (;;) {}`);
    assert.equal(result.status, 'incomplete', `${result.status}: ${result.logs}`);
    assert.equal(result.checks[0].termination, 'timeout');
  });
});
