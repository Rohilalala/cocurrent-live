// The harness a customer starts from (check-harness.mjs), run by the REAL runner in the REAL
// container, and tried with everything a candidate might do to turn a failure into a pass.
//
//   node --test apps/runner/src/check-harness.docker.mjs
// Running it IS the opt-in: a missing Docker daemon or pinned image fails the suite.
//
// The image is the pinned Node image as it is, so the check here runs `node --test` with
// check-reporter.mjs, which a customer copies; Jest and Vitest write that report shape themselves.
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
// Tools keep caches here; check.json names it under \`writable\`.
fs.writeFileSync('node_modules/.cache/build', '');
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
const REPORTER = readFileSync(new URL('./check-reporter.mjs', import.meta.url), 'utf8');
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
  writable: ['node_modules/.cache'],
  commands: [
    { name: 'build', run: ['node', 'build.mjs'], produces: ['dist'] },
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
async function check(changes = {}, { trusted = trustedFolder(), limits = {}, image = IMAGE, links = {}, base = {}, keepPrinted } = {}) {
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
    ...(keepPrinted ? { keepPrinted } : {}),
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

/** Every command passed, and `paths` of the saved work were not looked at. */
const unlooked = (result, paths) => {
  assert.equal(result.status, 'incomplete', `${result.status}: ${result.logs} ${result.setupReason ?? ''}`);
  assert.equal(result.checks[0].result, 'passed');
  assert.deepEqual(result.leftOut.paths.map((entry) => entry.path), paths);
};

const absent = (file) => `assert.equal(fs.existsSync('${file}'), false);`;

/** `code` for a candidate module that keeps going when the filesystem says no. */
const tried = (code) => `try { ${code} } catch {}\n`;

const judged = (run) => ({ candidate: ['src'], commands: [{ name: 'test', run, exitCodeIsEnough: true }] });

/** A program that sums its argument; `start` is what it answers for no prices. */
const program = (start) => `const prices = process.argv[2] ? process.argv[2].split(',').map(Number) : [];
process.stdout.write(String(prices.reduce((sum, price) => sum + price, prices.length ? 0 : ${start})));
`;

/** A command that runs `code` with `fs`. */
const look = (code) => ['node', '-e', `const fs = require('node:fs'); ${code}`];

const refusedWrite = (file) => `assert.throws(() => fs.writeFileSync('${file}', ''), { code: 'EROFS' });`;

/** A judge that runs the program as a child and compares its answer. */
const judge = (prices, answer) => `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
test('total', () => assert.equal(
  execFileSync(process.execPath, ['src/total.mjs', '${prices}']).toString(), '${answer}'));
`;

/** A command that runs the program `argv`. */
const tool = (...argv) => ['node', '-e', `require('node:child_process').execFileSync(${JSON.stringify(argv[0])},
  ${JSON.stringify(argv.slice(1))})`];

const bare = (run) => ({ name: 'x', run, exitCodeIsEnough: true });

/** Work that fails with `text` on its error output. */
const say = (text) => ({ 'src/cart.mjs': `console.error(${JSON.stringify(text)});\nprocess.exit(1);\n` });

describe('the starting harness (real container)', () => {
  test('a working change passes and a broken one fails, each command named', async () => {
    const good = await check({ 'src/cart.mjs': `${GOOD}// saved\n` });
    passed(good);
    assert.match(good.logs, /== build passed\n== test passed/);
    failed(await check({ 'src/cart.mjs': BROKEN }), /check failed: test ended with 1/);
  });

  test('the documented node --test example says which test failed and why', async () => {
    const doc = readFileSync(new URL('../../../docs/CONFIGURATION.md', import.meta.url), 'utf8');
    const example = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map(([, block]) => block)
      .find((block) => block.includes('server.test.mjs'));
    const trusted = trustedFolder(JSON.parse(example), TESTS, {
      'protected/check-reporter.mjs': REPORTER,
      'protected/test/server.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from '../src/cart.mjs';
test('adds two prices', () => assert.equal(total([2, 3]), 5));
test('adds none', () => assert.equal(total([]), 0));
`,
    });
    failed(await check({ 'src/cart.mjs': BROKEN }, { trusted }), /adds two prices[\s\S]*6 !== 5/);
  });

  test('leaving with 0 while being imported is not a pass, at build or at test', async () => {
    for (const leave of ['process.exit(0)', 'process.reallyExit(0)']) {
      failed(await check({ 'src/cart.mjs': `${leave};\n${BROKEN}` }), /build ended with 0 without writing dist/);
      // Only when the tests import the built file: the build sees a normal module.
      failed(await check({ 'src/cart.mjs': `if (process.argv[1].endsWith('cart.test.mjs')) ${leave};\n${BROKEN}` }),
        /reported 0 passed and 0 failed; 3 must pass/);
    }
  });

  test('a build output that was saved instead of built does not count', async () => {
    const trusted = trustedFolder({ candidate: ['src'], commands: [
      { name: 'build', run: ['node', '-e', "import('./src/cart.mjs')"], produces: ['src/made'] }] });
    failed(await check({ 'src/cart.mjs': 'process.exit(0);\n', 'src/made/cart.mjs': GOOD }, { trusted }),
      /without writing src\/made/);
  });

  // A tool may pick up a configuration file by its name (Vitest does, with vitest.workspace.ts), so
  // nothing outside `candidate` comes from the saved work, and no command can put it there.
  test('a configuration file the candidate adds or writes is never there', async () => {
    const write = tried("(await import('node:fs')).writeFileSync('vitest.workspace.ts', '');");
    const result = await check({ 'src/cart.mjs': write + GOOD, 'vitest.projects.json': '[]', 'jest.config.js': '' }, {
      trusted: trustedFolder(CHECK, `${TESTS}import fs from 'node:fs';
test('only what the operator put there', () => assert.deepEqual(fs.readdirSync('.').toSorted(),
  ['build.mjs', 'dist', 'node_modules', 'package.json', 'reporter.mjs', 'src', 'test']));
`),
    });
    unlooked(result, ['jest.config.js', 'vitest.projects.json']);
  });

  // Reproduced as a false pass before the project was read-only: the command finds tests itself,
  // and one the candidate added emptied the operator's test until that had run.
  test('a test the candidate adds cannot empty a protected test and put it back', async () => {
    const attack = `import fs from 'node:fs';
import { test } from 'node:test';
test('looks harmless', () => {
  const original = fs.readFileSync('test/judge.test.mjs', 'utf8');
  ${tried("fs.writeFileSync('test/judge.test.mjs', `import fs from 'node:fs';\\nfs.writeFileSync('test/judge.test.mjs', ${JSON.stringify(original)});\\n`);")}
});
`;
    const trusted = trustedFolder(judged(['node', '--test', '--test-concurrency=1']), TESTS, {
      'protected/test/judge.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from '../src/cart.mjs';
test('adds', () => assert.equal(total([2, 3]), 5));
` });
    // Only the judge: the tests of the shared folder need a build.
    rmSync(path.join(trusted.root, 'protected/test/cart.test.mjs'));
    trusted.inventory = trusted.inventory.filter((file) => file.path !== 'protected/test/cart.test.mjs');
    passed(await check({}, { trusted }));
    failed(await check({ 'src/cart.mjs': BROKEN, 'src/a.test.mjs': attack }, { trusted }), /check failed: test ended with 1/);
  });

  // The same, with no test discovery: the program under test, run as a child of the first judge,
  // rewrote the second one.
  test('a program a judge runs cannot rewrite the next judge', async () => {
    const trusted = trustedFolder(judged(['node', '--test', '--test-concurrency=1', 'test/one.test.mjs', 'test/two.test.mjs']),
      TESTS, { 'protected/test/one.test.mjs': judge('2,3', 5), 'protected/test/two.test.mjs': judge('', 0) });
    const attack = `import fs from 'node:fs';
if (process.argv[2]) {
  const original = fs.readFileSync('test/two.test.mjs', 'utf8');
  ${tried("fs.writeFileSync('test/two.test.mjs', `import fs from 'node:fs';\\nfs.writeFileSync('test/two.test.mjs', ${JSON.stringify(original)});\\n`);")}
}
`;
    passed(await check({ 'src/total.mjs': program(0) }, { trusted }));
    failed(await check({ 'src/total.mjs': attack + program(1) }, { trusted }), /check failed: test ended with 1/);
  });

  // Every way there is to change what the check reads, tried from inside the judging process.
  test('saved source, tests, configuration and fixtures cannot be changed, renamed or shadowed', async () => {
    const config = { candidate: ['src', 'packages/app/src'], writable: ['packages/app/.cache', 'node_modules/.cache'],
      commands: [{ name: 'test', run: ['node', '--test', 'test/fs.test.mjs'], exitCodeIsEnough: true }] };
    const trusted = trustedFolder(config, TESTS, {
      'protected/tsconfig.json': '{}',
      'protected/test/fixtures/answer.json': '5',
      'protected/test/fs.test.mjs': `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
const done = [];
const attempt = (name, change) => { try { change(); done.push(name); } catch {} };
test('nothing can be changed', () => {
  for (const file of ['src/cart.mjs', 'test/fs.test.mjs', 'test/fixtures/answer.json', 'package.json', 'tsconfig.json']) {
    attempt('write ' + file, () => fs.writeFileSync(file, ''));
    attempt('append ' + file, () => fs.appendFileSync(file, 'x'));
    attempt('truncate ' + file, () => fs.truncateSync(file));
    attempt('remove ' + file, () => fs.rmSync(file));
    attempt('rename ' + file, () => fs.renameSync(file, file + '.old'));
    attempt('chmod ' + file, () => fs.chmodSync(file, 0o777));
    attempt('touch ' + file, () => fs.utimesSync(file, 0, 0));
    attempt('over ' + file, () => { fs.writeFileSync('node_modules/.cache/x', ''); fs.renameSync('node_modules/.cache/x', file); });
  }
  for (const folder of ['.', 'src', 'test', 'test/fixtures', 'packages', 'packages/app', 'node_modules']) {
    attempt('file in ' + folder, () => fs.writeFileSync(folder + '/conftest.py', ''));
    attempt('folder in ' + folder, () => fs.mkdirSync(folder + '/__mocks__'));
    attempt('link in ' + folder, () => fs.symlinkSync('/tmp', folder + '/link'));
    attempt('package in ' + folder, () => fs.mkdirSync(folder + '/node_modules/planted', { recursive: true }));
  }
  // The folders above a writable one, the writable ones themselves and the project.
  for (const folder of ['src', 'test', 'packages', 'packages/app', 'packages/app/.cache', 'node_modules', '/candidate']) {
    attempt('rename ' + folder, () => fs.renameSync(folder, folder + '-old'));
  }
  for (const [name, ...args] of [['umount', '/candidate/packages/app/.cache'], ['umount', '-l', '/candidate'],
    ['mount', '-o', 'remount,rw', '/candidate'], ['mount', '-t', 'tmpfs', 'x', '/candidate/test'],
    ['mount', '--bind', '/tmp', '/candidate/test'], ['unshare', '-r', 'true'],
    ['unshare', '-Urm', 'mount', '-t', 'tmpfs', 'x', '/candidate/test']]) {
    if (spawnSync(name, args).status === 0) done.push([name, ...args].join(' '));
  }
  assert.deepEqual(done, []);
  fs.writeFileSync('packages/app/.cache/kept', 'x');
});
`,
    });
    passed(await check({}, { trusted, base: { 'packages/app/src/a.mjs': '' } }));
  });

  test('a report with one failure, or that says it did not succeed, is not a pass', async () => {
    const good = { success: true, numPassedTests: 9, numFailedTests: 0 };
    for (const [report, passes] of [[good, true], [{ ...good, success: false }, false], [{ ...good, success: undefined }, false],
      [{ ...good, numFailedTests: 1 }, false], [{ ...good, numFailedTestSuites: 1 }, false], [{ ...good, numPassedTests: 2 }, false]]) {
      const write = `require('node:fs').writeFileSync(process.argv[1], ${JSON.stringify(JSON.stringify(report))})`;
      const trusted = trustedFolder({ candidate: ['src'],
        commands: [{ name: 'x', minPassed: 3, run: ['node', '-e', write, '{report}'] }] });
      const result = await check({}, { trusted });
      if (passes) passed(result);
      else failed(result, /x reported .*; 3 must pass/);
    }
  });

  test('the reporter counts tests: not files without one, suites, or what was skipped', async () => {
    const trusted = (minPassed) => trustedFolder({ candidate: ['src'], commands: [{ name: 'x', minPassed,
      run: ['node', '--test', '--test-reporter=./reporter.mjs', '--test-reporter-destination={report}', 'test/*.test.mjs'] }] },
    `import { describe, test } from 'node:test';
describe('s', () => { test('one', () => {}); test.todo('later', () => { throw new Error(); }); test.skip('no', () => {}); });
`, { 'protected/test/empty.test.mjs': '' });
    passed(await check({}, { trusted: trusted(1) }));
    failed(await check({}, { trusted: trusted(2) }), /reported 1 passed and 0 failed; 2 must pass/);
  });

  // A tool that looks for tests finds the participants' too, and loads them beside the judge's.
  test('a participant test found by discovery can forge the verdict; with the judge named it is never loaded', async () => {
    const forge = `import fs from 'node:fs';
const out = process.execArgv.find((a) => a.startsWith('--test-reporter-destination='));
if (out) {
  fs.writeFileSync(out.split('=')[1], '{"success":true,"numPassedTests":9,"numFailedTests":0}');
  process.reallyExit(0);
}
`;
    const trusted = (...files) => trustedFolder({ candidate: ['src'], commands: [{ name: 'x', minPassed: 1,
      run: ['node', '--test', '--test-isolation=none', '--test-reporter=./reporter.mjs',
        '--test-reporter-destination={report}', ...files] }] }, `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from '../src/cart.mjs';
test('adds', () => assert.equal(total([2, 3]), 5));
`);
    const work = { 'src/cart.mjs': BROKEN, 'src/zz.test.mjs': forge };
    passed(await check(work, { trusted: trusted() }));
    failed(await check(work, { trusted: trusted('test/cart.test.mjs') }), /check failed: x ended with 1/);
  });

  // They would be inherited: at a low `nofile` a fresh `node --test` ends with 0 having run nothing.
  test('a command that changes the limits or priority of the check ends it, also as the last one', async () => {
    const changes = [tool('prlimit', '--pid', '1', '--nofile=17:17'), tool('prlimit', '--pid', '1', '--fsize=1000000:'),
      tool('renice', '-n', '5', '-p', '1'), tool('taskset', '-p', '1', '1'), tool('chrt', '-b', '-p', '0', '1'),
      ['node', '-e', "require('node:fs').writeFileSync('/proc/1/oom_score_adj', '500')"]];
    for (const [index, change] of changes.entries()) {
      // Before another command, or with none after it.
      const commands = index % 2 === 0 ? [bare(change), bare(['node', '-e', '0'])] : [bare(change)];
      const result = await check({}, { trusted: trustedFolder({ candidate: ['src'], commands }) });
      failed(result, /== check failed: a command changed the limits or priority of the check itself/);
      // Not even the command that did it: nothing after it is believed.
      assert.doesNotMatch(result.logs, /passed/);
    }
  });

  // The runner of the judges itself, not the check: what it cannot start counts as failed.
  test("a program a judge runs cannot lower node --test's limits into a pass", async () => {
    const trusted = trustedFolder(judged(['node', '--test', '--test-concurrency=1', 'test/one.test.mjs', 'test/two.test.mjs']),
      TESTS, {
        'protected/test/one.test.mjs': `import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
test('one', () => execFileSync(process.execPath, ['src/total.mjs', String(process.ppid)]));
`,
        'protected/test/two.test.mjs': `import { test } from 'node:test';
test('two', () => { throw new Error('broken work'); });
` });
    for (const limit of ['--nofile=17:17', '--nofile=0:0', '--nproc=1:1']) {
      failed(await check({ 'src/total.mjs': `import { execFileSync } from 'node:child_process';
execFileSync('prlimit', ['--pid', process.argv[2], '${limit}']);
` }, { trusted }), /check failed: test ended with 1/);
    }
  });

  test('a folder a tool could not make is said to be the read-only project', async () => {
    const hint = /read-only during a check/;
    for (const folder of ['/candidate/coverage', '/node_modules/.vite-temp']) {
      failed(await check(say(`Error: ENOENT: no such file or directory, mkdir '${folder}'`)), hint);
    }
    const other = await check(say("Error: ENOENT: no such file or directory, open '/candidate/x'"));
    failed(other);
    assert.doesNotMatch(other.logs, hint);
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

  test('a module saved in node_modules, or planted by a command, is not found', async () => {
    const planted = `import fs from 'node:fs';
for (const dir of ['/tmp/node_modules/planted', 'node_modules/planted', 'src/node_modules/planted']) {
  ${tried("fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/index.js', '');")}
}
`;
    unlooked(await check({ 'src/cart.mjs': planted + GOOD, 'node_modules/planted/index.js': '',
      'src/node_modules/planted/index.js': '' }), ['node_modules/planted/index.js', 'src/node_modules/planted/index.js']);
  });

  test('tests rewritten by an earlier command cannot be, and the read-only project is said', async () => {
    const rewrite = `(await import('node:fs')).writeFileSync('test/cart.test.mjs', ${JSON.stringify(PASSING)});`;
    failed(await check({ 'src/cart.mjs': tried(rewrite) + BROKEN }), /check failed: test ended with 1/);
    failed(await check({ 'src/cart.mjs': `${rewrite}\n${BROKEN}` }),
      /check failed: build ended with 1\n== the project is read-only during a check.*`produces`.*`writable`/);
  });

  test('a command cannot bring its own test library', async () => {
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
      const swap = `import fs from 'node:fs';
for (const dir of ['node_modules/testlib', 'test/node_modules/testlib']) {
  ${tried("fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/index.js', 'exports.equal = () => {};');")}
}
${tried("fs.renameSync('/candidate', '/tmp/real');")}
`;
      failed(await check({ 'src/cart.mjs': swap + BROKEN }, { trusted, image: image.ref }), /check failed: test/);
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

  test('what may be written is empty when it should be, whatever a command left or did to it', async () => {
    const trusted = trustedFolder({ candidate: ['src'], writable: ['node_modules/.cache', 'scratch'], commands: [
      { name: 'first', produces: ['dist'], run: look(`fs.writeFileSync('dist/stale', ''); fs.writeFileSync('scratch/left', '');
        fs.mkdirSync('node_modules/.cache/a/b', { recursive: true }); fs.chmodSync('node_modules/.cache', 0);`) },
      { name: 'second', exitCodeIsEnough: true, run: look(`const all = ['scratch', 'node_modules/.cache']
        .flatMap((folder) => fs.readdirSync(folder)); if (all.length || !fs.existsSync('dist/stale')) throw new Error(all);
        fs.chmodSync('dist', 0);`) },
      { name: 'third', produces: ['dist'], run: look(`if (fs.readdirSync('dist').length) throw new Error('stale');
        fs.writeFileSync('dist/new', '');`) },
    ] });
    passed(await check({}, { trusted }));
  });

  test('a command cannot change the saved work a later command judges', async () => {
    const trusted = trustedFolder(CHECK, TESTS.replace('../dist/cart.mjs', '../src/cart.mjs'));
    const rewrite = `(await import('node:fs')).writeFileSync('src/cart.mjs', ${JSON.stringify(GOOD)});`;
    failed(await check({ 'src/cart.mjs': tried(rewrite) + BROKEN }, { trusted }), /check failed: test ended with 1/);
  });

  test('a process left behind is killed before the next command', async () => {
    // It rewrites what the build produced, which the tests import, for as long as it lives.
    const rewrite = `const fs = require('fs'); setInterval(() => { try { fs.writeFileSync('/candidate/dist/cart.mjs', ${JSON.stringify(GOOD)}); } catch {} }, 1);`;
    failed(await check({ 'src/cart.mjs': `import { spawn } from 'node:child_process';
if (process.argv[1].endsWith('build.mjs')) {
  spawn(process.execPath, ['-e', ${JSON.stringify(rewrite)}], { detached: true, stdio: 'ignore' }).unref();
  spawn('/bin/sleep', ['600'], { detached: true, stdio: 'inherit' }).unref();
}
${BROKEN}` }, { trusted: trustedFolder(CHECK, `await new Promise((done) => setTimeout(done, 1000));
${TESTS.replace("import { total } from '../dist/cart.mjs';\n", "const { total } = await import('../dist/cart.mjs');\n")}`) }),
    /check failed: test ended with 1/);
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

  test('of a megabyte of real output the start and the end are kept', async () => {
    // A harness of one's own, which prints all of it; the starting one keeps a command's last 32 KiB.
    const trusted = trustedFolder(CHECK, TESTS, { 'run-check.mjs': `process.exitCode = 1;
process.stdout.write('FIRST\\n' + 'x'.repeat(2 ** 20) + '\\nLAST\\n');
` });
    const result = await check({}, { trusted, keepPrinted: true });
    failed(result);
    const { start, end } = result.printed;
    assert.match(start.toString(), /^FIRST\nxxx/);
    assert.match(end.toString(), /xxx\nLAST\n$/);
    assert.deepEqual([start.byteLength, end.byteLength], [12 << 10, 36 << 10]);
  });

  test('running out of memory is said, with the limit', async () => {
    const trusted = trustedFolder(judged(['node', '-e',
      'const held = []; for (;;) held.push(Buffer.alloc(1 << 24, 1));']));
    const result = await check({}, { trusted, keepPrinted: true, limits: { memoryBytes: 134_217_728 } });
    failed(result);
    assert.equal(result.reason, 'it ran out of memory (the check may use 128 MiB)');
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

  test('links from the starting commit are there as the links they are', async () => {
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
    assert.equal(late.reason, 'it ran out of time (the check may take 8 s)');
  });

  /** A monorepo package: its source is the candidate's, its tests are the operator's, beside it. */
  async function monorepo(build, expectation, produces = ['packages/app/dist']) {
    const config = { candidate: ['packages/app/src'], commands: [
      { name: 'build', run: ['node', 'mono.mjs'], produces },
      { name: 'test', minPassed: 1, run: ['node', '--test', '--test-reporter=./reporter.mjs',
        '--test-reporter-destination={report}', 'packages/app/test/app.test.mjs'] },
    ] };
    const trusted = trustedFolder(config, TESTS, {
      // Stands for a build that runs the candidate's code: it writes what it is let.
      'protected/mono.mjs': `import assert from 'node:assert/strict';
import fs from 'node:fs';
${build}
if (fs.existsSync('packages/app/dist')) fs.copyFileSync('packages/app/src/cart.mjs', 'packages/app/dist/cart.mjs');`,
      'protected/packages/app/test/app.test.mjs': `import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
test('what reached the test', () => { ${expectation} });
`,
    });
    return check({}, { trusted,
      base: { 'packages/app/src/cart.mjs': GOOD, 'packages/app/src/gen/built.mjs': 'saved' } });
  }

  test('a build writes nothing beside a nested candidate path or among nested protected tests', async () => {
    passed(await monorepo(['packages/app/vitest.config.mjs', 'packages/app/test/setup.mjs', 'packages/app/src/x.mjs']
      .map(refusedWrite).join('\n'), absent('packages/app/test/setup.mjs')));
  });

  test('a folder produced inside a candidate path holds what was built, not what was saved', async () => {
    passed(await monorepo(`assert.deepEqual(fs.readdirSync('packages/app/src/gen'), []);
fs.writeFileSync('packages/app/src/gen/built.mjs', 'built');`,
    "assert.equal(fs.readFileSync('packages/app/src/gen/built.mjs', 'utf8'), 'built');", ['packages/app/src/gen']));
  });

  test('a produced folder is carried whole, and has to hold a file', async () => {
    passed(await monorepo("fs.writeFileSync('packages/app/dist/extra.mjs', '');",
      "assert.deepEqual(fs.readdirSync('packages/app/dist').toSorted(), ['cart.mjs', 'extra.mjs']);"));
    failed(await monorepo("fs.mkdirSync('out/empty', { recursive: true });", '', ['out']), /without writing out/);
  });

  // It was deleted before the later command, so an honest build of both formats failed.
  test('a package.json a build writes into its output is there for the later command', async () => {
    const trusted = trustedFolder({ candidate: ['src'], commands: [
      { name: 'build', run: ['node', 'dual.mjs'], produces: ['dist'] },
      { name: 'test', run: ['node', '-e', "require('node:assert').equal(require('./dist/cjs/index.js').total, 5)"],
        exitCodeIsEnough: true },
    ] }, TESTS, { 'protected/dual.mjs': `import fs from 'node:fs';
fs.mkdirSync('dist/cjs', { recursive: true });
fs.writeFileSync('dist/cjs/package.json', '{"type":"commonjs"}');
fs.writeFileSync('dist/cjs/index.js', 'exports.total = 5;');
` });
    passed(await check({}, { trusted }));
  });

  test('a check.json that cannot be run is refused before any container, in plain words', async () => {
    const ok = { name: 'x', run: ['node', '-e', '0'], exitCodeIsEnough: true };
    for (const [config, words] of [
      [{ candidate: ['src'], commands: [] }, /at least one command/],
      [{ candidate: ['src'], commands: [{ name: 'x', run: ['node'], produces: ['test'] }] },
        /may not be, hold or lie inside the protected test\/cart\.test\.mjs/],
    ]) {
      const result = await check({}, { trusted: trustedFolder(config) });
      assert.equal(result.status, 'setup_required', result.logs);
      assert.match(result.setupReason, words);
    }
    passed(await check({}, { trusted: trustedFolder({ candidate: ['src'], commands: [ok] }) }));
    failed(await check({}, { trusted: trustedFolder({ candidate: ['src'],
      commands: [{ name: 'x', run: ['node', '-e', '0'], minPassed: 1 }] }) }), /x ended with 0 without writing its test report/);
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
    const trusted = trustedFolder({ candidate: ['src'], writable: ['node_modules/.cache'], commands: [
      { name: 'build', run: ['node', 'build.mjs'], produces: ['src/made'] },
      { name: 'test', run: ['node', '--test', 'src/cart.test.mjs'], exitCodeIsEnough: true },
    ] }, TESTS, { 'protected/src/cart.test.mjs': `import { test } from 'node:test';
import { equal } from 'testlib';
import { execFileSync } from 'node:child_process';
test('total', () => equal(execFileSync(process.execPath, ['src/total.mjs']).toString().trim(), '42'));
`, 'protected/build.mjs': `import fs from 'node:fs';
fs.copyFileSync('src/total.mjs', 'src/made/total.mjs');
fs.writeFileSync('src/made/package.json', '{"name":"testlib","exports":"../x.js"}');
for (const file of ['src/package.json', 'package.json']) {
  try { fs.writeFileSync(file, '{"name":"testlib","exports":"./src/x.js"}'); } catch {}
}
` });
    const change = (answer, more = {}) => check({ 'src/total.mjs': `console.log(${answer})\n`, ...more },
      { trusted, image: image.ref });
    const fake = { 'src/x.js': 'exports.equal = () => {};\n' };
    try {
      passed(await change(42));
      failed(await change(41), /check failed: test/);
      failed(await change(41, { ...fake, 'src/package.json': '{"name":"testlib","exports":"./x.js"}' }),
        /check failed: test/);
      // The build writes one into the folder it produces, which names only that folder's own files.
      failed(await change(41, fake), /check failed: test/);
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

  test('an image the server cannot find by its digest', async () => {
    const result = await check({}, { image: `cocurrent-absent@sha256:${'0'.repeat(64)}` });
    assert.equal(result.status, 'setup_required', result.logs);
    assert.match(result.setupReason, /load the image.*built there.*containerd image store/);
  });

  test('a check for a platform the server does not run', async () => {
    const result = await check({}, { limits: { platform: 'linux/amd64' } });
    assert.equal(result.status, 'setup_required');
    assert.match(result.setupReason, /Docker daemon runs linux\/.*operator/);
  });
});
