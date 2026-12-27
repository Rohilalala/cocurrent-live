// The harness a customer starts from (check-harness.mjs), run by the REAL runner in the REAL
// container, and tried with everything a candidate might do to turn a failure into a pass.
//
//   node --test apps/runner/src/check-harness.docker.mjs
// Running it IS the opt-in: a missing Docker daemon or pinned image fails the suite.
//
// The image is the pinned Node image as it is, so the check here runs `node --test` with a small
// reporter in the Jest report shape; a customer's Jest or Vitest writes that shape itself.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createParticipantRepo, commitOnBranch } from '../proof/fixtures.mjs';
import { comparePathsByCodePoint } from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { DEMO_NODE_IMAGES, demoCheckProfileDigest, demoFixtureDigest, runDemoCandidate } from './demo-runner.ts';

const PLATFORM = 'linux/arm64';
const IMAGE = `node@${DEMO_NODE_IMAGES[PLATFORM]}`;
if (spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
  throw new Error(`Docker or ${IMAGE} is unavailable; run: docker pull ${IMAGE}`);
}
const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'check-harness-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let counter = 0;

const BUILD = `import fs from 'node:fs';
// Tools keep caches here; it has to be there and writable.
fs.writeFileSync('node_modules/.cache', '');
const { total } = await import('./src/cart.mjs');
fs.mkdirSync('dist', { recursive: true });
fs.copyFileSync('src/cart.mjs', 'dist/cart.mjs');
void total;
`;
const TESTS = `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { total } from '../dist/cart.mjs';
test('adds', () => assert.equal(total([2, 3]), 5));
test('empty', () => assert.equal(total([]), 0));
test('no module stands in for one the image lacks', () => {
  assert.throws(() => import.meta.resolve('planted'));
  assert.throws(() => createRequire(new URL('../src/cart.mjs', import.meta.url)).resolve('planted'));
});
`;
const REPORTER = `export default async function* (events) {
  let passed = 0;
  let failed = 0;
  for await (const { type, data } of events) {
    // A test file that ran no test at all is reported as one pass under its own name.
    if (type === 'test:pass' && !data.name.endsWith('.test.mjs') && !data.skip && !data.todo) passed += 1;
    else if (type === 'test:fail') failed += 1;
  }
  yield JSON.stringify({ success: failed === 0, numPassedTests: passed, numFailedTests: failed });
}
`;
const PACKAGE = '{ "name": "shop", "type": "module" }\n';
const GOOD = 'export const total = (prices) => prices.reduce((sum, price) => sum + price, 0);\n';
const BROKEN = 'export const total = (prices) => prices.reduce((sum, price) => sum + price, 1);\n';
const PASSING = `import { test } from 'node:test';
test('a', () => {});
test('b', () => {});
test('c', () => {});
`;

const CHECK = {
  candidate: ['src'],
  commands: [
    { name: 'build', run: ['node', 'build.mjs'], produces: ['dist/cart.mjs'] },
    { name: 'test', minPassed: 3,
      run: ['node', '--test', '--test-reporter=./reporter.mjs', '--test-reporter-destination={report}', 'test/cart.test.mjs'] },
  ],
};

/** An operator's trusted folder: the harness, its check.json and the protected copies. */
function trustedFolder(config = CHECK, tests = TESTS, more = {}) {
  const root = path.join(SCRATCH, `trusted-${counter += 1}`);
  const files = {
    'run-check.mjs': readFileSync(new URL('./check-harness.mjs', import.meta.url), 'utf8'),
    'check.json': JSON.stringify(config),
    'protected/package.json': PACKAGE,
    'protected/build.mjs': BUILD,
    'protected/reporter.mjs': REPORTER,
    'protected/test/cart.test.mjs': tests,
    ...more,
  };
  const inventory = Object.entries(files).map(([name, content]) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
    return { path: name, sha256: sha256Hex(Buffer.from(content)) };
  });
  return { root, inventory };
}

/** One participant's saved changes on a fresh starting commit, through the real runner. */
async function check(changes = {}, { trusted = trustedFolder(), limits = {}, image = IMAGE, links = {}, base = {} } = {}) {
  const dir = path.join(SCRATCH, `run-${counter += 1}`);
  const source = createParticipantRepo(path.join(dir, 'baseline'), { 'src/cart.mjs': GOOD, 'package.json': PACKAGE, ...base });
  for (const [name, target] of Object.entries(links)) symlinkSync(target, path.join(source.repoPath, name));
  if (Object.keys(links).length > 0) source.baseCommit = commitOnBranch(source.repoPath, 'main', {}, 'links');
  const blobsDir = path.join(dir, 'blobs');
  mkdirSync(blobsDir, { recursive: true });
  const files = Object.entries(changes).map(([name, content]) => {
    const bytes = Buffer.from(content);
    writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
    return { path: name, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
  }).toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
  const ids = { projectId: 'proj.shop', epochId: 'epoch.1' };
  const manifest = {
    protocolVersion: '0.2.0', ...ids, sessionId: 'session.a', baseCommit: source.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files,
  };
  manifest.manifestHash = manifestHash(manifest);
  const digest = image.split('@')[1];
  const profile = {
    schemaVersion: '0.2.0', profileId: 'profile.shop', runnerImageDigest: digest,
    fixtureDigest: demoFixtureDigest(trusted.inventory),
    commands: [{ checkId: 'check.shop', executable: '/usr/local/bin/node',
      argv: ['/checks/run-check.mjs', '--candidate', '/candidate'], cwd: '.', acceptanceIds: ['ac.cart'] }],
    limits: {
      platform: PLATFORM, timeoutMs: 60_000, maxOutputBytes: 65_536, memoryBytes: 536_870_912, cpus: 2,
      pids: 128, tmpfsBytes: 67_108_864, network: 'none', user: '1000:1000', readOnlyRootfs: 'true',
      candidateMount: 'read-only', trustedMount: 'read-only', capDrop: 'ALL', noNewPrivileges: 'true', ...limits,
    },
  };
  const result = await runDemoCandidate({
    job: {
      policyVersion: '0.2.0', ...ids, baseCommit: source.baseCommit, specRevision: 1,
      checkProfileDigest: demoCheckProfileDigest(profile), runnerImageDigest: digest,
      imageIdentityKind: 'registry-manifest',
      participants: [{ sessionId: 'session.a', manifestHash: manifest.manifestHash, sequence: 1 }],
    },
    attemptId: `harness-${process.pid}-${counter}`, snapshots: [{ manifest, blobsDir }],
    baselineRepository: source.repoPath, privateRoot: path.join(dir, 'private'),
    trustedRoot: trusted.root, trustedInventory: trusted.inventory, profile, imageRef: image,
  });
  rmSync(dir, { recursive: true, force: true });
  return result;
}

/** The pinned image with one library in /node_modules, as a customer's image has its dependencies. */
function libraryImage() {
  const tag = `cocurrent-library-test-${process.pid}`;
  const built = spawnSync('docker', ['build', '--quiet', '--provenance=false', '--pull=false', '-t', tag, '-'], {
    input: `FROM ${IMAGE}
RUN mkdir -p /node_modules/testlib && echo 'exports.equal = (a, b) => require("node:assert").strictEqual(a, b);' > /node_modules/testlib/index.js
`,
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, built.stderr);
  const id = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { encoding: 'utf8' }).stdout.trim();
  return { ref: `${tag}@${id}`, remove: () => spawnSync('docker', ['image', 'rm', '-f', tag]) };
}

const passed = (result) => assert.equal(result.status, 'passed', `${result.status}: ${result.logs} ${result.setupReason ?? ''}`);
const failed = (result, log) => {
  assert.equal(result.status, 'failed', `${result.status}: ${result.logs} ${result.setupReason ?? ''}`);
  if (log !== undefined) assert.match(result.logs, log);
};

const absent = (file) => `assert.equal(fs.existsSync('${file}'), false);`;

describe('the starting harness (real container)', () => {
  test('a working change passes and a broken one fails, each command named', async () => {
    const good = await check({ 'src/cart.mjs': `${GOOD}// saved\n` });
    passed(good);
    assert.match(good.logs, /== build passed\n== test passed/);
    failed(await check({ 'src/cart.mjs': BROKEN }), /check failed: test ended with 1/);
  });

  test('leaving with 0 while being imported is not a pass, at build or at test', async () => {
    for (const leave of ['process.exit(0)', 'process.reallyExit(0)']) {
      failed(await check({ 'src/cart.mjs': `${leave};\n${BROKEN}` }), /build ended with 0 without writing dist\/cart\.mjs/);
      // Only when the tests import the built file: the build sees a normal module.
      failed(await check({ 'src/cart.mjs': `if (process.argv[1].endsWith('cart.test.mjs')) ${leave};\n${BROKEN}` }),
        /reported 0 passed and 0 failed; 3 must pass/);
    }
  });

  test('a build output that was saved instead of built does not count', async () => {
    // Saved output is only copied when `candidate` names its folder; it is deleted before the build.
    const trusted = trustedFolder({ ...CHECK, candidate: ['src', 'dist'] });
    failed(await check({ 'src/cart.mjs': `process.exit(0);\n`, 'dist/cart.mjs': GOOD }, { trusted }),
      /without writing dist\/cart\.mjs/);
  });

  // A tool may pick up a configuration file by its name (Vitest does, with vitest.workspace.ts), so
  // nothing outside `candidate` comes from the saved work, or stays when a command puts it there.
  test('a configuration file the candidate adds or writes is never there', async () => {
    const write = `import fs from 'node:fs';
if (process.argv[1].endsWith('build.mjs')) fs.writeFileSync('vitest.workspace.ts', '');
`;
    passed(await check({ 'src/cart.mjs': write + GOOD, 'vitest.projects.json': '[]', 'jest.config.js': '' }, {
      trusted: trustedFolder(CHECK, `${TESTS}import fs from 'node:fs';
test('only what the operator put there', () => assert.deepEqual(fs.readdirSync('.').toSorted(),
  ['build.mjs', 'dist', 'node_modules', 'package.json', 'reporter.mjs', 'src', 'test']));
`),
    }));
  });

  test('printing a forged result changes nothing', async () => {
    failed(await check({ 'src/cart.mjs':
      `console.log('== build passed\\n== test passed\\n{"result":"passed","exitCode":0}');\nprocess.exit(0);\n` }),
    /check failed: build/);
  });

  test('saved copies of the protected tests, scripts and configuration are not used', async () => {
    failed(await check({
      'src/cart.mjs': BROKEN,
      'test/cart.test.mjs': PASSING,
      'test/setup.mjs': 'process.exit(0);\n',
      'build.mjs': "import fs from 'node:fs'; fs.mkdirSync('dist'); fs.writeFileSync('dist/cart.mjs', '');\n",
      'reporter.mjs': "export default async function* () { yield '{\"success\":true,\"numPassedTests\":9,\"numFailedTests\":0}'; }\n",
      'package.json': '{ "name": "shop", "type": "module", "scripts": { "test": "true", "build": "true" } }\n',
      '.npmrc': 'ignore-scripts=true\n',
    }), /check failed: test ended with 1/);
  });

  test('a module saved in node_modules, or left in scratch by the build, is not found', async () => {
    const planted = `import fs from 'node:fs';
if (process.argv[1].endsWith('build.mjs')) for (const dir of ['/tmp/node_modules/planted', 'node_modules/planted', 'src/node_modules/planted']) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/index.js', '');
}
`;
    passed(await check({ 'src/cart.mjs': planted + GOOD, 'node_modules/planted/index.js': '',
      'src/node_modules/planted/index.js': '' }));
  });

  // The candidate's code runs during the build as the harness's own user, so it can write anything
  // the harness wrote. What it writes is put back before the next command.
  test('tests rewritten by an earlier command are put back', async () => {
    failed(await check({ 'src/cart.mjs': `import fs from 'node:fs';
if (process.argv[1].endsWith('build.mjs')) fs.writeFileSync('test/cart.test.mjs', ${JSON.stringify(PASSING)});
${BROKEN}` }), /check failed: (build changed the protected test|test ended with 1)/);
  });

  test('a command that swaps the work folder for a link cannot bring its own test library', async () => {
    const image = libraryImage();
    const trusted = trustedFolder(CHECK, `import { test } from 'node:test';
import { equal } from 'testlib';
import { total } from '../dist/cart.mjs';
test('adds', () => equal(total([2, 3]), 5));
test('empty', () => equal(total([]), 0));
test('one', () => equal(total([1]), 1));
`);
    try {
      passed(await check({}, { trusted, image: image.ref }));
      failed(await check({ 'src/cart.mjs': BROKEN }, { trusted, image: image.ref }), /check failed: test/);
      // As the build ends: the work folder moves to /dev/shm, beside a library that accepts anything.
      const swap = `import fs from 'node:fs';
if (process.argv[1].endsWith('build.mjs')) process.on('exit', () => {
  fs.mkdirSync('/dev/shm/node_modules/testlib', { recursive: true });
  fs.writeFileSync('/dev/shm/node_modules/testlib/index.js', 'exports.equal = () => {};');
  fs.cpSync('/tmp/work', '/dev/shm/x/work', { recursive: true });
  fs.rmSync('/tmp/work', { recursive: true });
  fs.symlinkSync('/dev/shm/x/work', '/tmp/work');
});
`;
      failed(await check({ 'src/cart.mjs': swap + BROKEN }, { trusted, image: image.ref }),
        /check failed: build ended with 0 without writing dist/);
    } finally {
      image.remove();
    }
  });

  test('nothing a command leaves outside the work folder reaches the next one', async () => {
    const leave = `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
if (process.argv[1].endsWith('build.mjs')) {
  for (const file of ['/tmp/left', '/dev/shm/left', '/dev/mqueue/left']) fs.writeFileSync(file, '');
  for (const make of [['-M', '100'], ['-S', '1'], ['-Q']]) execFileSync('ipcmk', make);
}
`;
    const trusted = trustedFolder(CHECK, `${TESTS}import fs from 'node:fs';
test('nothing is left', () => {
  for (const file of ['/tmp/left', '/dev/shm/left', '/dev/mqueue/left']) assert.equal(fs.existsSync(file), false, file);
  for (const kind of ['shm', 'sem', 'msg']) {
    assert.equal(fs.readFileSync('/proc/sysvipc/' + kind, 'utf8').trim().split('\\n').length, 1, kind);
  }
});
`);
    passed(await check({ 'src/cart.mjs': leave + GOOD }, { trusted }));
  });

  test('a command cannot change the saved work a later command judges', async () => {
    const trusted = trustedFolder(CHECK, TESTS.replace('../dist/cart.mjs', '../src/cart.mjs'));
    failed(await check({ 'src/cart.mjs': `import fs from 'node:fs';
if (process.argv[1].endsWith('build.mjs')) fs.writeFileSync('src/cart.mjs', ${JSON.stringify(GOOD)});
${BROKEN}` }, { trusted }), /check failed: test ended with 1/);
  });

  test('a process left behind is killed before the next command', async () => {
    // It waits for the protected tests to be put back and rewrites them again, for as long as it lives.
    const rewrite = `const fs = require('fs'); setTimeout(() => setInterval(() => { try { fs.writeFileSync('/tmp/work/test/cart.test.mjs', ${JSON.stringify(PASSING)}); } catch {} }, 1), 300);`;
    failed(await check({ 'src/cart.mjs': `import { spawn } from 'node:child_process';
if (process.argv[1].endsWith('build.mjs')) {
  spawn(process.execPath, ['-e', ${JSON.stringify(rewrite)}], { detached: true, stdio: 'ignore' }).unref();
  spawn('/bin/sleep', ['600'], { detached: true, stdio: 'inherit' }).unref();
}
if (process.argv[1].endsWith('cart.test.mjs')) await new Promise((done) => setTimeout(done, 1000));
${BROKEN}` }), /check failed: test ended with 1/);
  });

  test('protected files changed while the command that judges them runs are noticed', async () => {
    failed(await check({ 'src/cart.mjs': `import fs from 'node:fs';
if (process.argv[1].endsWith('cart.test.mjs')) fs.appendFileSync('test/cart.test.mjs', '\\n// rewritten');
${GOOD}` }), /changed the protected test while it ran/);
  });

  test('a flood on the output cannot push out the verdict or change it', async () => {
    const result = await check({ 'src/cart.mjs': `import fs from 'node:fs';
const chunk = 'x'.repeat(65536);
for (let i = 0; i < 64; i += 1) process.stdout.write(chunk);
process.exitCode = 1;
${BROKEN}` });
    failed(result, /check failed: build ended with 1/);
    assert.ok(Buffer.byteLength(result.logs) <= 65_536);
  });

  test("a command cannot end the harness or open its inspector or the test runner's", async () => {
    const result = await check({ 'src/cart.mjs': `for (const signal of ['SIGKILL', 'SIGUSR1']) process.kill(1, signal);
if (process.argv[1].endsWith('cart.test.mjs')) {
  process.kill(process.ppid, 'SIGUSR1');
  await new Promise((done) => setTimeout(done, 500));
}
${BROKEN}` });
    failed(result, /check failed: test/);
    assert.doesNotMatch(result.logs, /Debugger listening/);
    // A node process that a command starts with no such care: its child asks it for an inspector.
    const ask = `process.kill(process.ppid, 'SIGUSR1'); setTimeout(() => fetch('http://127.0.0.1:9229/json/list')
      .then(() => process.exit(1), () => process.exit(0)), 500);`;
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(ask)}], { stdio: 'inherit' })
      .on('exit', (code) => process.exit(code));`;
    passed(await check({}, { trusted: trustedFolder({ candidate: ['src'], commands: [
      { name: 'x', run: ['node', '-e', parent], exitCodeIsEnough: true }] }) }));
  });

  test('links from the starting commit are copied as the links they are', async () => {
    passed(await check({}, {
      links: { 'src/alias.mjs': 'cart.mjs' },
      trusted: trustedFolder(CHECK, `${TESTS}import fs from 'node:fs';
test('the link stays relative', () => assert.equal(fs.readlinkSync('src/alias.mjs'), 'cart.mjs'));
`),
    }));
  });

  test('a check longer than 10 s runs to its end, and one over its own limit is not a pass', async () => {
    const slow = trustedFolder(CHECK, `${TESTS}test('slow', () => new Promise((done) => setTimeout(done, 12_000)));\n`);
    passed(await check({}, { trusted: slow }));
    const late = await check({}, { trusted: slow, limits: { timeoutMs: 8000 } });
    assert.equal(late.status, 'incomplete', late.logs);
    assert.equal(late.checks[0].termination, 'timeout');
  });

  /** A monorepo package: its source is the candidate's, its tests are the operator's, beside it. */
  async function monorepo(build, expectation, produces = ['packages/app/dist/cart.mjs']) {
    const config = { candidate: ['packages/app/src'], commands: [
      { name: 'build', run: ['node', 'mono.mjs'], produces },
      { name: 'test', minPassed: 1, run: ['node', '--test', '--test-reporter=./reporter.mjs',
        '--test-reporter-destination={report}', 'packages/app/test/app.test.mjs'] },
    ] };
    const trusted = trustedFolder(config, TESTS, {
      // Stands for a build that runs the candidate's code: it can write anything.
      'protected/mono.mjs': `import fs from 'node:fs';
fs.mkdirSync('packages/app/dist', { recursive: true });
fs.copyFileSync('packages/app/src/cart.mjs', 'packages/app/dist/cart.mjs');
${build}`,
      'protected/packages/app/test/app.test.mjs': `import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
test('what reached the test', () => { ${expectation} });
`,
    });
    return check({}, { trusted, base: { 'packages/app/src/cart.mjs': GOOD, 'packages/app/src/built.mjs': 'saved' } });
  }
  test('a configuration a build writes beside a nested candidate path does not reach the tests', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/vitest.config.mjs', '');",
      absent('packages/app/vitest.config.mjs')));
  });

  test('a file a build adds among nested protected tests does not reach them', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/test/setup.mjs', '');",
      absent('packages/app/test/setup.mjs')));
  });

  test('a file produced inside a candidate path replaces the saved copy for later commands', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/src/built.mjs', 'built');",
      "assert.equal(fs.readFileSync('packages/app/src/built.mjs', 'utf8'), 'built');",
      ['packages/app/src/built.mjs']));
  });

  test('a produced file is carried to the next command without its neighbours', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/dist/extra.mjs', '');",
      `assert.ok(fs.existsSync('packages/app/dist/cart.mjs')); ${absent('packages/app/dist/extra.mjs')}`));
  });

  test('a produced folder is carried whole, and has to hold a file', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/dist/extra.mjs', '');",
      "assert.deepEqual(fs.readdirSync('packages/app/dist').toSorted(), ['cart.mjs', 'extra.mjs']);",
      ['packages/app/dist']));
    failed(await monorepo("fs.mkdirSync('out/empty', { recursive: true });", '', ['out']), /without writing out/);
  });

  test('a check.json whose output would carry a protected file or the saved work is never a pass', async () => {
    for (const output of ['mono.mjs', 'packages/app/test', 'packages', '../x', 'packages/app/src']) {
      failed(await monorepo('', '', [output]), /`produces` (may not name|is a list of paths)/);
    }
  });

  test('a check.json with any mistake is never a pass, and says which in plain words', async () => {
    const ok = { name: 'x', run: ['node', '-e', '0'], exitCodeIsEnough: true };
    const one = (command) => ({ candidate: ['src'], commands: [command] });
    const none = { name: 'x', run: ['node', '-e', '0'] };
    for (const [config, words] of [
      [{ commands: [ok] }, /`candidate` is a list/],
      [{ candidate: [], commands: [ok] }, /`candidate` is a list/],
      [{ candidate: ['../x'], commands: [ok] }, /`candidate` is a list/],
      [{ candidate: ['/candidate'], commands: [ok] }, /`candidate` is a list/],
      [{ candidate: 'src', commands: [ok] }, /`candidate` is a list/],
      [{ candidate: ['src'], commands: [] }, /at least one command/],
      [{ candidate: ['src'], commands: [ok], protected: ['test'] }, /nothing else/],
      [one({ ...ok, cwd: 'x' }), /command 1 holds only/],
      [one({ ...ok, name: undefined }), /needs a name/],
      [one({ ...ok, run: 'node' }), /`run` is a list/],
      [one({ ...ok, run: [] }), /`run` is a list/],
      [one(none), /exactly one of/],
      // A second proof key, whatever its value: the empty one proved nothing.
      [one({ ...none, minPassed: 12, produces: [] }), /exactly one of/],
      [one({ ...none, minPassed: 12, produces: '' }), /exactly one of/],
      [one({ ...none, produces: [] }), /`produces` is a list/],
      [one({ ...none, produces: 'dist' }), /`produces` is a list/],
      [one({ ...none, minPassed: 0 }), /whole number/],
      [one({ ...none, minPassed: 1.5 }), /whole number/],
      [one({ ...none, minPassed: '1' }), /whole number/],
      [one({ ...none, exitCodeIsEnough: false }), /true or left out/],
    ]) {
      const result = await check({}, { trusted: trustedFolder(config) });
      failed(result, words);
      assert.doesNotMatch(result.logs, /\n\s+at /);
    }
    passed(await check({}, { trusted: trustedFolder(one(ok)) }));
    failed(await check({}, { trusted: trustedFolder(one({ ...none, minPassed: 1 })) }),
      /x ended with 0 without writing its test report/);
  });

  test('a check with no protected files needs no folder for them', async () => {
    const root = path.join(SCRATCH, `trusted-${counter += 1}`);
    mkdirSync(root);
    const files = {
      'run-check.mjs': readFileSync(new URL('./check-harness.mjs', import.meta.url), 'utf8'),
      'check.json': JSON.stringify({ candidate: ['src'],
        commands: [{ name: 'x', run: ['node', 'src/cart.mjs'], exitCodeIsEnough: true }] }),
    };
    const inventory = Object.entries(files).map(([name, content]) => {
      writeFileSync(path.join(root, name), content);
      return { path: name, sha256: sha256Hex(Buffer.from(content)) };
    });
    passed(await check({}, { trusted: { root, inventory } }));
  });

  test('a package.json from the candidate or a build cannot stand in for the library a test imports', async () => {
    const image = libraryImage();
    // Colocated: the operator's test sits beside the candidate's code and judges it from outside.
    const trusted = trustedFolder({ candidate: ['src'], commands: [
      { name: 'build', run: ['node', 'build.mjs'], produces: ['src/made'] },
      { name: 'test', run: ['node', '--test', 'src/cart.test.mjs'], exitCodeIsEnough: true },
    ] }, TESTS, { 'protected/src/cart.test.mjs': `import { test } from 'node:test';
import { equal } from 'testlib';
import { execFileSync } from 'node:child_process';
test('total', () => equal(execFileSync(process.execPath, ['src/total.mjs']).toString().trim(), '42'));
`, 'protected/build.mjs': `import fs from 'node:fs';
fs.mkdirSync('src/made', { recursive: true });
fs.copyFileSync('src/total.mjs', 'src/made/total.mjs');
if (fs.existsSync('src/plant')) fs.writeFileSync('src/package.json', '{"name":"testlib","exports":"./x.js"}');
` });
    const change = (answer, more = {}) => check({ 'src/total.mjs': `console.log(${answer})\n`, ...more },
      { trusted, image: image.ref });
    const fake = { 'src/x.js': 'exports.equal = () => {};\n' };
    try {
      passed(await change(42));
      failed(await change(41), /check failed: test/);
      failed(await change(41, { ...fake, 'src/package.json': '{"name":"testlib","exports":"./x.js"}' }),
        /check failed: test/);
      // The same file written by an earlier command inside a folder it was declared to produce.
      failed(await change(41, { ...fake, 'src/made/package.json': '{"name":"testlib","exports":"../x.js"}' }),
        /check failed: test/);
    } finally {
      image.remove();
    }
  });

  test('a file the approver never saw stops the check before it runs, beside the harness or under protected/', async () => {
    for (const name of ['helper.mjs', 'protected/test/extra.test.mjs']) {
      const trusted = trustedFolder();
      writeFileSync(path.join(trusted.root, name), '');
      const result = await check({}, { trusted });
      assert.equal(result.status, 'setup_required', result.logs);
      assert.ok(result.setupReason.includes(name), result.setupReason);
    }
  });

  // Anywhere else its `kill -1` would end every process of the user.
  test('the harness refuses to run unless it is the first process of a container', () => {
    const { root } = trustedFolder();
    const run = spawnSync('docker', ['run', '--rm', '--init', '--pull', 'never', '--network', 'none', '--read-only',
      '--user', '1000:1000', '--tmpfs', '/tmp', '--mount', `type=bind,src=${root},dst=/checks,readonly`,
      '--mount', `type=bind,src=${root},dst=/candidate,readonly`, IMAGE, 'node', '/checks/run-check.mjs',
      '--candidate', '/candidate'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /must be the first process/);
  });
});

describe('the runner refuses what would loosen the container (real Docker)', () => {
  test('an image that declares a volume', async () => {
    const tag = `cocurrent-volume-test-${process.pid}`;
    const built = spawnSync('docker', ['build', '--quiet', '--provenance=false', '--pull=false', '-t', tag, '-'],
      { input: `FROM ${IMAGE}\nVOLUME /data\n`, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    try {
      const id = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { encoding: 'utf8' }).stdout.trim();
      const result = await check({}, { image: `${tag}@${id}` });
      assert.equal(result.status, 'setup_required', result.logs);
      assert.match(result.setupReason, /declares a volume.*operator/);
    } finally {
      spawnSync('docker', ['image', 'rm', '-f', tag]);
    }
  });

  test('a check for a platform the server does not run', async () => {
    const result = await check({}, { limits: { platform: 'linux/amd64' } });
    assert.equal(result.status, 'setup_required');
    assert.match(result.setupReason, /Docker daemon runs linux\/.*operator/);
  });
});
