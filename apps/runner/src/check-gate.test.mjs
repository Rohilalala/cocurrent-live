// Which checks the runner accepts, and what it prepares for them. No container is started: the
// runner's injected `containerRunner` stands where Docker would.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivateStore, importBaselineInterruptible } from '../proof/assembly.mjs';
import { git as gitRun } from '../proof/git.mjs';
import { treeRecord, writeBlob, writeTree } from './tree-crafting.mjs';
import { createParticipantRepo, commitOnBranch } from '../proof/fixtures.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import {
  CHECK_LIMIT_RANGES, DEMO_NODE_IMAGES, checkProfileViolation, demoCheckProfileDigest, demoFixtureDigest,
  outputEnds, runDemoCandidate,
} from './demo-runner.ts';
import { fateOf, unchecked } from './check-file.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCHEMA = JSON.parse(readFileSync(path.join(REPO, 'specs/check-profile.schema.json'), 'utf8'));
const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'check-gate-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

const IMAGE = `sha256:${'a'.repeat(64)}`;
const REF = `registry.example/check@${IMAGE}`;
const HARNESS = 'export default 0;\n';
const TRUSTED = path.join(SCRATCH, 'trusted');
mkdirSync(TRUSTED, { recursive: true });
writeFileSync(path.join(TRUSTED, 'harness.mjs'), HARNESS);
const INVENTORY = [{ path: 'harness.mjs', sha256: sha256Hex(Buffer.from(HARNESS)) }];

/** A customer's own check: its own ids, harness path and image. */
const PROFILE = {
  schemaVersion: '0.2.0', profileId: 'profile.shop', runnerImageDigest: IMAGE,
  fixtureDigest: demoFixtureDigest(INVENTORY),
  commands: [{
    checkId: 'check.shop', executable: '/usr/local/bin/node',
    argv: ['/checks/harness.mjs', '--candidate', '/candidate'], cwd: '.',
    acceptanceIds: ['ac.cart', 'ac.total'],
  }],
  limits: {
    platform: 'linux/arm64', timeoutMs: 600_000, maxOutputBytes: 1_048_576, memoryBytes: 4_294_967_296,
    cpus: 4, pids: 1024, tmpfsBytes: 2_147_483_648, network: 'none', user: '1000:1000',
    readOnlyRootfs: 'true', candidateMount: 'read-only', trustedMount: 'read-only', capDrop: 'ALL',
    noNewPrivileges: 'true',
  },
};

const changed = (change) => { const copy = structuredClone(PROFILE); change(copy, copy.commands[0]); return copy; };

describe('the gate: a shape that can be run safely', () => {
  test('a customer check at every ceiling is accepted, and so is each smallest value', () => {
    assert.equal(checkProfileViolation(PROFILE, REF, INVENTORY), null);
    const smallest = changed((p) => {
      for (const [key, [min]] of Object.entries(CHECK_LIMIT_RANGES)) p.limits[key] = min;
    });
    assert.equal(checkProfileViolation(smallest, REF, INVENTORY), null);
  });

  const refusals = {
    'no command': [(p) => { p.commands = []; }, /exactly one command/],
    'two commands': [(p, c) => { p.commands = [c, c]; }, /exactly one command/],
    'no checkId': [(p, c) => { c.checkId = ''; }, /checkId/],
    'another executable': [(p, c) => { c.executable = '/bin/sh'; }, /usr\/local\/bin\/node/],
    'a flag before the harness': [(p, c) => { c.argv = ['-e', '--candidate', '/candidate']; }, /harness under \/checks/],
    'a harness in the candidate': [(p, c) => { c.argv[0] = '/candidate/harness.mjs'; }, /harness under \/checks/],
    'a harness path with ..': [(p, c) => { c.argv[0] = '/checks/../harness.mjs'; }, /harness under \/checks/],
    'another second argument': [(p, c) => { c.argv[1] = '--require'; }, /harness under \/checks/],
    'another candidate path': [(p, c) => { c.argv[2] = '/tmp'; }, /harness under \/checks/],
    'a fourth argument': [(p, c) => { c.argv.push('--x'); }, /harness under \/checks/],
    'a harness outside the trusted files': [(p, c) => { c.argv[0] = '/checks/other.mjs'; }, /not one of the trusted files/],
    'another cwd': [(p, c) => { c.cwd = '..'; }, /cwd/],
    'no acceptance id': [(p, c) => { c.acceptanceIds = []; }, /acceptance id/],
    'an acceptance id twice': [(p, c) => { c.acceptanceIds = ['ac.cart', 'ac.cart']; }, /acceptance id/],
    'a bad acceptance id': [(p, c) => { c.acceptanceIds = ['no spaces']; }, /acceptance id/],
    'another platform': [(p) => { p.limits.platform = 'linux/ppc64le'; }, /platform must be/],
    'a network': [(p) => { p.limits.network = 'host'; }, /must set network to none/],
    'root': [(p) => { p.limits.user = '0:0'; }, /must set user/],
    'a writable root filesystem': [(p) => { p.limits.readOnlyRootfs = 'false'; }, /readOnlyRootfs/],
    'kept capabilities': [(p) => { p.limits.capDrop = 'NONE'; }, /capDrop/],
    'new privileges': [(p) => { delete p.limits.noNewPrivileges; }, /noNewPrivileges/],
    'a writable candidate': [(p) => { p.limits.candidateMount = 'read-write'; }, /candidateMount/],
    'a writable trusted folder': [(p) => { p.limits.trustedMount = 'read-write'; }, /trustedMount/],
    'an image tag': [(p) => { p.runnerImageDigest = 'node:24'; }, /sha256 digest/],
    'another fixtureDigest': [(p) => { p.fixtureDigest = 'b'.repeat(64); }, /fixtureDigest/],
    'a limit written as text': [(p) => { p.limits.cpus = '1'; }, /limit cpus/],
  };
  for (const [key, [min, max]] of Object.entries(CHECK_LIMIT_RANGES)) {
    refusals[`${key} above the ceiling`] = [(p) => { p.limits[key] = max + 1; }, new RegExp(`limit ${key}`)];
    refusals[`${key} below the floor`] = [(p) => { p.limits[key] = min - 1; }, new RegExp(`limit ${key}`)];
  }
  for (const [name, [change, reason]] of Object.entries(refusals)) {
    test(`refused: ${name}`, () => {
      assert.match(String(checkProfileViolation(changed(change), REF, INVENTORY)), reason);
    });
  }

  test('refused: an image reference that is not the pinned image', () => {
    for (const ref of [`registry.example/check@sha256:${'b'.repeat(64)}`, 'registry.example/check:latest',
      `--privileged@${IMAGE}`, `${REF} extra`, `a@b@${IMAGE}`]) {
      assert.match(String(checkProfileViolation(PROFILE, ref, INVENTORY)), /imageRef/, ref);
    }
  });

  test('refused: a missing or malformed list of trusted files, and no profile at all', () => {
    assert.match(String(checkProfileViolation(PROFILE, REF, [])), /no list of trusted files/);
    for (const bad of [[...INVENTORY, ...INVENTORY], [{ path: '../x', sha256: INVENTORY[0].sha256 }],
      [{ path: 'harness.mjs', sha256: 'abc' }]]) {
      assert.match(String(checkProfileViolation(PROFILE, REF, bad)), /bad or repeated entry/);
    }
    assert.match(String(checkProfileViolation(null, REF, INVENTORY)), /exactly one command/);
  });

  test('every reason says who can act and names nothing internal', () => {
    for (const [name, [change]] of Object.entries(refusals)) {
      const reason = checkProfileViolation(changed(change), REF, INVENTORY);
      assert.match(reason, /operator/, name);
      assert.doesNotMatch(reason, /demo|manifest|job\b|materializ|blob/i, name);
    }
  });

  test('the published schema allows exactly the ceilings the runner allows', () => {
    const limits = SCHEMA.$defs.containerLimits.properties;
    assert.deepEqual(
      Object.fromEntries(Object.keys(CHECK_LIMIT_RANGES).map((k) => [k, [limits[k].minimum, limits[k].maximum]])),
      structuredClone({ ...CHECK_LIMIT_RANGES }));
    const numeric = Object.keys(limits).filter((k) => limits[k].type === 'integer');
    assert.deepEqual(numeric.toSorted(), Object.keys(CHECK_LIMIT_RANGES).toSorted());
    assert.deepEqual(limits.platform.enum.toSorted(), Object.keys(DEMO_NODE_IMAGES).toSorted());
  });
});

let counter = 0;

/** Run one saved change over `baseline` with the customer profile, stopping where Docker would start. */
async function prepare(baseline, changes = { 'src/a.ts': 'export const a = 2;\n' }, over = {}) {
  const dir = path.join(SCRATCH, `run-${counter += 1}`);
  const blobsDir = path.join(dir, 'blobs');
  mkdirSync(blobsDir, { recursive: true });
  const source = over.source ?? createParticipantRepo(path.join(dir, 'baseline'), baseline);
  const files = Object.entries(changes).map(([rel, content]) => {
    if (content === null) return { path: rel, operation: 'delete', sha256: null, size: 0, mode: '100644' };
    const bytes = Buffer.from(content);
    writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
    return { path: rel, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
  });
  files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  over.tamper?.(blobsDir);
  const ids = { projectId: 'proj.shop', epochId: 'epoch.1' };
  const manifest = {
    protocolVersion: '0.2.0', ...ids, sessionId: 'session.a', baseCommit: source.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files,
  };
  manifest.manifestHash = manifestHash(manifest);
  let plan = null;
  const result = await runDemoCandidate({
    job: {
      policyVersion: '0.2.0', ...ids, baseCommit: source.baseCommit, specRevision: 1,
      checkProfileDigest: demoCheckProfileDigest(over.profile ?? PROFILE), runnerImageDigest: IMAGE, imageIdentityKind: 'registry-manifest',
      participants: [{ sessionId: 'session.a', manifestHash: manifest.manifestHash, sequence: 1 }],
    },
    attemptId: `gate-${counter}`, snapshots: [{ manifest, blobsDir }],
    baselineRepository: source.repoPath, privateRoot: path.join(dir, 'private'),
    trustedRoot: TRUSTED, trustedInventory: INVENTORY, profile: PROFILE, imageRef: REF,
    containerRunner: (planned) => {
      plan = planned;
      return { started: true, exitCode: 0, stdout: '', stderr: '', termination: null, truncated: false,
        containerId: 'fake', cleanupFailed: false };
    },
    ...over.options,
  });
  return { result, plan, source, candidate: path.join(dir, 'private', `candidate-gate-${counter}`),
    store: path.join(dir, 'private', 'private.git') };
}

const BASE = { 'src/a.ts': 'export const a = 1;\n' };

describe('what an accepted check gets', () => {
  /** Run with a copy of the trusted folder that `add` has put something more into. */
  async function withExtra(add) {
    const root = mkdtempSync(path.join(SCRATCH, 'trusted-'));
    mkdirSync(path.join(root, 'my'));
    writeFileSync(path.join(root, 'harness.mjs'), HARNESS);
    add((name) => path.join(root, name));
    return prepare(BASE, undefined, { options: { trustedRoot: root } });
  }

  test('nothing unlisted is in the trusted folder: files beside and under it, links, folders of them', async () => {
    for (const [name, add] of [
      ['extra.mjs', (at) => writeFileSync(at('extra.mjs'), '')],
      ['my/protected/setup.mjs', (at) => { mkdirSync(at('my/protected')); writeFileSync(at('my/protected/setup.mjs'), ''); }],
      ['linked', (at) => symlinkSync('my', at('linked'))],
      ['socket', (at) => execFileSync('mkfifo', [at('socket')])],
      ['my/.DS_Store', (at) => writeFileSync(at('my/.DS_Store'), '')],
    ]) {
      const { result, plan } = await withExtra(add);
      assert.equal(result.status, 'setup_required', name);
      assert.ok(result.setupReason.includes(`approved list: ${name}; the operator needs to remove it`), result.setupReason);
      assert.equal(plan, null);
    }
  });

  test('only five unlisted names are given, and an empty folder is nothing', async () => {
    const many = await withExtra((at) => { for (let i = 0; i < 9; i += 1) writeFileSync(at(`x${i}`), ''); });
    assert.equal(many.result.setupReason.match(/\bx\d\b/g).length, 5);
    const empty = await withExtra((at) => mkdirSync(at('my/empty')));
    assert.equal(empty.result.status, 'passed', empty.result.setupReason);
  });

  test('its own ids and limits reach the container, with isolation fixed', async () => {
    const { result, plan } = await prepare(BASE);
    assert.equal(result.status, 'passed', result.setupReason);
    assert.equal(result.checks[0].checkId, 'check.shop');
    assert.equal(plan.timeoutMs, 600_000);
    assert.equal(plan.maxOutputBytes, 1_048_576);
    const argv = plan.createArgv.join(' ');
    for (const flag of ['--pull never', '--no-healthcheck', '--log-driver none', '--network none',
      '--user 1000:1000', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges',
      '--memory 4294967296', '--cpus 4', '--pids-limit 1024', 'size=2147483648']) {
      assert.ok(argv.includes(flag), flag);
    }
  });

  test('a project larger than the old limits is prepared: 2,001 files and one of 5 MiB', async () => {
    const many = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`gen/f${i}.txt`, `${i}\n`]));
    const { result } = await prepare({ ...BASE, ...many, 'assets/big.bin': 'x'.repeat(5 << 20) });
    assert.equal(result.status, 'passed', result.setupReason);
  });

  test('a file over 25 MiB is refused with what to do', async () => {
    const { result, plan } = await prepare({ ...BASE, 'big.bin': 'x'.repeat((25 << 20) + 1) });
    assert.equal(result.status, 'setup_required');
    assert.match(result.setupReason, /big\.bin is .* per file.*remove or shrink/);
    assert.equal(plan, null);
  });

  test('a link in the starting commit is in the candidate', async () => {
    const dir = path.join(SCRATCH, 'linked');
    const source = createParticipantRepo(dir, BASE);
    symlinkSync('a.ts', path.join(dir, 'src/link.ts'));
    source.baseCommit = commitOnBranch(dir, 'main', {}, 'link');
    const { result, candidate } = await prepare(null, undefined, { source });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.equal(readlinkSync(path.join(candidate, 'src/link.ts')), 'a.ts');
  });

  test('only the starting commit itself is fetched, none of its history', async () => {
    const dir = path.join(SCRATCH, 'history');
    const source = createParticipantRepo(dir, BASE);
    source.baseCommit = commitOnBranch(dir, 'main', { 'src/b.ts': 'b\n' }, 'second');
    const { result, store } = await prepare(null, undefined, { source });
    assert.equal(result.status, 'passed', result.setupReason);
    const held = execFileSync('git', ['--git-dir', store, 'rev-list', '--count', 'refs/private/baseline']);
    assert.equal(held.toString().trim(), '1');
  });

  test('a starting commit the repository does not hold is thrown, to be tried again', async () => {
    const source = createParticipantRepo(path.join(SCRATCH, 'other'), BASE);
    await assert.rejects(prepare(null, undefined, { source: { ...source, baseCommit: 'c'.repeat(40) } }),
      /starting repository/);
  });

  // A partial clone fetches what it lacks by running what its settings name, when its objects are read.
  test('a starting repository that is a partial clone and lacks a file runs none of its settings', async () => {
    const dir = path.join(SCRATCH, 'partial');
    const source = createParticipantRepo(dir, BASE);
    const git = (...args) => execFileSync('git', ['-C', dir, ...args]).toString().trim();
    const program = path.join(SCRATCH, 'program');
    const ran = path.join(SCRATCH, 'program-ran');
    writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
    for (const [key, value] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'],
      ['remote.origin.promisor', 'true'], ['remote.origin.url', dir], ['remote.origin.uploadpack', program]]) {
      git('config', key, value);
    }
    const blob = git('rev-parse', 'HEAD:src/a.ts');
    rmSync(path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    // The runner's own reads; fetch's other end refuses by itself in this Git.
    assert.throws(() => gitRun(path.join(dir, '.git'), ['cat-file', 'blob', blob]));
    assert.equal(existsSync(ran), false, 'the program its settings name ran');
    await assert.rejects(prepare(null, undefined, { source }), /starting repository/);
    assert.equal(existsSync(ran), false, 'the program its settings name ran');
  });

  test("Docker's own words stay in the logs, out of the reason", async () => {
    const { result } = await prepare(BASE, undefined, { options: {
      containerRunner: () => ({ started: false, exitCode: null, stdout: '', stderr: 'invalid mount /srv/private/x',
        termination: 'create_failed', truncated: false, containerId: null, cleanupFailed: false }),
    } });
    assert.match(result.setupReason, /^container could not be created: .*operator/);
    assert.ok(!result.setupReason.includes('/srv/private'));
    assert.match(result.logs, /invalid mount/);
  });

  test('a cancel while the starting commit is being fetched stops the fetch', async () => {
    const source = createParticipantRepo(path.join(SCRATCH, 'cancelled-fetch'), BASE);
    const store = createPrivateStore(path.join(SCRATCH, 'cancelled-fetch.git'));
    const controller = new AbortController();
    const fetching = importBaselineInterruptible(
      store, source.repoPath, source.baseCommit, source.baseCommit, {}, controller.signal);
    controller.abort();
    await assert.rejects(fetching);
  });

  test('a limit that is not a whole number is refused, not thrown', async () => {
    const profile = { ...PROFILE, limits: { ...PROFILE.limits, cpus: 1.5 } };
    const { result, plan } = await prepare(BASE, undefined, { options: {
      profile,
    } });
    assert.equal(result.status, 'setup_required');
    assert.match(result.setupReason, /not a whole number/);
    assert.equal(plan, null);
  });

  test('fetching the starting commit does not hold the event loop', async () => {
    const source = createParticipantRepo(path.join(SCRATCH, 'async'), BASE);
    const store = createPrivateStore(path.join(SCRATCH, 'async.git'));
    let turned = false;
    setImmediate(() => { turned = true; });
    await importBaselineInterruptible(store, source.repoPath, source.baseCommit, source.baseCommit, {});
    assert.ok(turned, 'nothing else could run while git fetched');
  });
});

const digest = (text) => sha256Hex(Buffer.from(text));
/** The customer's inventory with a check.json, and more trusted files, added. */
const listing = (checkFile, more = {}) => [...INVENTORY, ...Object.entries({ 'check.json': checkFile, ...more })
  .map(([name, content]) => ({ path: name, sha256: digest(content) }))];
const GUARDED = { 'protected/test/cart.test.mjs': '1', 'protected/packages/app/test/app.test.mjs': '2',
  'protected/package.json': '{}' };
const run = { name: 'x', run: ['node', '-e', '0'] };
const ok = { ...run, exitCodeIsEnough: true };
const making = (...produces) => ({ ...run, produces });

/** What the gate says of this check.json. */
function verdict(config, more = GUARDED) {
  const content = typeof config === 'string' ? config : JSON.stringify(config);
  const inventory = listing(content, more);
  return checkProfileViolation({ ...PROFILE, fixtureDigest: demoFixtureDigest(inventory) }, REF, inventory, content);
}

const single = (command) => ({ candidate: ['src'], commands: [command] });
const writing = (...writable) => ({ candidate: ['src'], writable, commands: [ok] });

// A report written only to a file leaves a failure with nothing to read.
test('a documented command whose reporter writes the report file also has one that prints', () => {
  const doc = readFileSync(path.join(REPO, 'docs/CONFIGURATION.md'), 'utf8');
  const commands = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].flatMap(([, block]) => JSON.parse(block).commands ?? []);
  const said = commands.map((command) => command.run.join(' '));
  assert.match(said.find((line) => line.includes('vitest')), /--reporter=default /);
  assert.match(said.find((line) => line.includes('server.test.mjs')), /--test-reporter=spec --test-reporter-destination=stdout /);
});

describe('the gate: a check.json that can be run', () => {
  test('one with everything is accepted', () => {
    assert.equal(verdict({ candidate: ['src', 'packages/app/src'],
      writable: ['node_modules/.cache', 'packages/app/node_modules/.vite', 'test/__snapshots__'],
      commands: [making('dist', 'src/generated'), making('dist'), { ...run, minPassed: 1 }, ok] }), null);
    assert.equal(verdict({ candidate: ['src'], writable: Array.from({ length: 32 }, (_, i) => `w${i}`), commands: [ok] }), null);
  });

  for (const [config, words] of [
    ['{', /it is not JSON/],
    [[], /nothing else/],
    [{ commands: [ok] }, /`candidate` is a list/],
    [{ candidate: [], commands: [ok] }, /`candidate` is a list/],
    [{ candidate: ['../x'], commands: [ok] }, /`candidate` is a list/],
    [{ candidate: ['/candidate'], commands: [ok] }, /`candidate` is a list/],
    [{ candidate: 'src', commands: [ok] }, /`candidate` is a list/],
    [{ candidate: ['src'], commands: [] }, /at least one command/],
    [{ candidate: ['src'], commands: [ok], protected: ['test'] }, /nothing else/],
    [single({ ...ok, cwd: 'x' }), /command 1 holds only/],
    [single({ ...ok, name: undefined }), /needs a name/],
    [single({ ...ok, run: 'node' }), /`run` is a list/],
    [single({ ...ok, run: [] }), /`run` is a list/],
    [single(run), /exactly one of/],
    // A second proof key, whatever its value: the empty one proved nothing.
    [single({ ...run, minPassed: 12, produces: [] }), /exactly one of/],
    [single({ ...run, produces: [] }), /`produces` is a list of folders/],
    [single({ ...run, produces: 'dist' }), /`produces` is a list of folders/],
    [single(making('../x')), /`produces` is a list of folders/],
    [single(making('a:b')), /`produces` is a list of folders/],
    [single(making('a\nb')), /`produces` is a list of folders/],
    [single({ ...run, minPassed: 0 }), /whole number/],
    [single({ ...run, minPassed: 1.5 }), /whole number/],
    [single({ ...run, minPassed: '1' }), /whole number/],
    [single({ ...run, exitCodeIsEnough: false }), /true or left out/],
    [writing('/tmp'), /`writable` is a list of folders/],
    [writing('.git'), /`writable` is a list of folders/],
    [{ ...writing(), ignored: 'docs' }, /`ignored` is a list/],
    [{ ...writing(), ignored: ['../x'] }, /`ignored` is a list/],
    [{ ...writing(), ignored: ['src'] }, /may not be or hold the candidate path src/],
    [{ candidate: ['a/src'], ignored: ['a'], commands: [ok] }, /may not be or hold the candidate path a\/src/],
    [{ ...writing(), ignored: ['src/notes.md'] }, /only a package\.json or node_modules there/],
    // In, around or at a protected file.
    [single(making('test/cart.test.mjs')), /protected test\/cart\.test\.mjs/],
    [single(making('test')), /protected test\/cart\.test\.mjs/],
    [single(making('package.json/x')), /protected package\.json/],
    [writing('packages'), /protected packages/],
    // At or around a candidate path; scratch not inside one either.
    [single(making('src')), /may not be or hold the candidate path src/],
    [{ candidate: ['packages/app/src'], commands: [making('packages/app')] }, /protected|candidate path/],
    [{ candidate: ['a/src'], commands: [making('a')] }, /may not be or hold the candidate path a\/src/],
    [writing('src'), /outside the candidate path src/],
    [writing('src/cache'), /outside the candidate path src/],
    // Where an import would look.
    [writing('node_modules'), /would let a package be planted/],
    [writing('node_modules/planted'), /would let a package be planted/],
    [writing('Node_Modules'), /would let a package be planted/],
    [single(making('src/node_modules')), /would let a package be planted/],
    [single(making('out/node_modules/x')), /would let a package be planted/],
    // Only a folder a command builds into may run programs.
    [{ ...writing(), runnable: 'out' }, /`runnable` is a list of folders under `produces`/],
    [{ ...writing(), runnable: ['../x'] }, /`runnable` is a list/],
    [{ candidate: ['src'], commands: [ok], runnable: ['out'] }, /`runnable`: out is not under `produces`/],
    [{ candidate: ['src'], writable: ['out'], runnable: ['out'], commands: [ok] }, /out is not under `produces`/],
    [{ candidate: ['src'], runnable: ['out/bin'], commands: [making('out')] }, /out\/bin is not under `produces`/],
    [{ candidate: ['src'], runnable: ['src'], commands: [making('out')] }, /src is not under `produces`/],
    [writing('a', 'a/b'), /a\/b lies inside a/],
    [{ candidate: ['src'], writable: ['out/cache'], commands: [making('out')] }, /out\/cache lies inside out/],
    [{ candidate: ['src'], writable: ['out'], commands: [making('out')] }, /only one of them/],
    [writing(...Array.from({ length: 33 }, (_, i) => `w${i}`)), /at most 32/],
  ]) {
    test(`refused: ${JSON.stringify(config).slice(0, 120)}`, () => {
      const reason = String(verdict(config));
      assert.match(reason, words);
      assert.match(reason, /operator/);
    });
  }

  test('`runnable` names folders of `produces`', () => {
    assert.equal(verdict({ candidate: ['src'], runnable: ['out', 'src/generated'],
      commands: [making('out', 'dist', 'src/generated')] }), null);
  });

  test('its content has to be given, and be the listed one', () => {
    const content = JSON.stringify({ candidate: ['src'], commands: [ok] });
    const inventory = listing(content);
    const profile = { ...PROFILE, fixtureDigest: demoFixtureDigest(inventory) };
    assert.equal(checkProfileViolation(profile, REF, inventory, Buffer.from(content)), null);
    for (const other of [undefined, `${content} `]) {
      assert.match(String(checkProfileViolation(profile, REF, inventory, other)), /missing or is not the approved one/);
    }
  });

  // The harness reads what is beside it; the runner lays out by what is at the top.
  test('a check.json below the top beside the harness, or protected/ without a check.json, is refused', () => {
    const at = (harness, names) => {
      const inventory = [harness, ...names].map((name) => ({ path: name, sha256: digest('{}') }));
      const profile = { ...PROFILE, fixtureDigest: demoFixtureDigest(inventory) };
      profile.commands = [{ ...PROFILE.commands[0], argv: [`/checks/${harness}`, '--candidate', '/candidate'] }];
      return String(checkProfileViolation(profile, REF, inventory, '{}'));
    };
    for (const names of [['h/check.json', 'h/protected/test/a.mjs'], ['h/Check.json'], ['check.json', 'h/check.json']]) {
      assert.match(at('h/run-check.mjs', names), /a harness that is not at the top/, names.join());
    }
    // A check.json at the top lays the project out for a harness that would read none beside itself.
    assert.match(at('h/run-check.mjs', ['check.json', 'protected/test/a.mjs']), /a harness that is not at the top/);
    assert.match(at('run-check.mjs', ['protected/test/a.mjs']), /protected\/ folder and no check\.json/);
    // A harness of one's own, lower down and with no check.json, is as it was.
    assert.equal(at('h/run-check.mjs', ['h/protected/a.mjs']), 'null');
  });

  test('check.json and protected/ spelled otherwise are refused', () => {
    for (const name of ['Check.json', 'CHECK.JSON', 'Protected/a', 'PROTECTED/a', 'check.j\u017fon']) {
      assert.match(String(verdict({ candidate: ['src'], commands: [ok] }, { [name]: 'x' })), /other letters/, name);
    }
  });
});

/** Run one saved change with a trusted folder that has a check.json; the container is not started. */
async function laid(config, {
  base = BASE, changes = { 'src/a.ts': 'export const a = 2;\n' }, protect = {}, links = {}, exitCode,
} = {}) {
  const root = mkdtempSync(path.join(SCRATCH, 'trusted-'));
  const files = { 'harness.mjs': HARNESS, 'check.json': JSON.stringify(config),
    ...Object.fromEntries(Object.entries(protect).map(([name, content]) => [`protected/${name}`, content])) };
  const inventory = Object.entries(files).map(([name, content]) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
    return { path: name, sha256: digest(content) };
  });
  const profile = { ...PROFILE, fixtureDigest: demoFixtureDigest(inventory) };
  const dir = mkdtempSync(path.join(SCRATCH, 'start-'));
  const source = createParticipantRepo(dir, base);
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    symlinkSync(target, path.join(dir, name));
  }
  if (Object.keys(links).length > 0) source.baseCommit = commitOnBranch(dir, 'main', {}, 'links');
  const exits = exitCode === undefined ? {} : { containerRunner: () => ({ started: true, exitCode, stdout: '',
    stderr: '', termination: null, truncated: false, containerId: 'fake', cleanupFailed: false }) };
  return prepare(null, changes,
    { source, profile, options: { trustedRoot: root, trustedInventory: inventory, profile, ...exits } });
}

/** Every file and link under `root`, links with their target. */
const listed = (root, under = '') => readdirSync(path.join(root, under), { withFileTypes: true }).flatMap((found) => {
  const name = path.join(under, found.name);
  if (found.isDirectory()) return listed(root, name);
  return found.isSymbolicLink() ? `${name} -> ${readlinkSync(path.join(root, name))}` : name;
}).toSorted();

/** Whether this disk takes the two names for one. */
const folds = (name, other) => {
  const probe = mkdtempSync(path.join(SCRATCH, 'fold-'));
  writeFileSync(path.join(probe, name), '');
  return existsSync(path.join(probe, other));
};

/** A list of paths that one participant saved, as the result gives it. */
const saidBy = (...names) => ({ paths: names.map((name) => ({ path: name, sessions: ['session.a'] })), count: names.length });

describe('the project as a check with a check.json sees it', () => {
  test('only a `runnable` folder is mounted so that programs in it run', async () => {
    const { result, plan } = await laid({ candidate: ['src'], writable: ['cache'], runnable: ['out'],
      commands: [making('out', 'dist')] });
    assert.equal(result.status, 'passed', result.setupReason);
    const mounts = plan.createArgv.filter((arg) => arg.includes(':rw,'));
    assert.deepEqual(mounts.map((arg) => arg.split(',').slice(0, 4).join(',')).toSorted(), [
      '/candidate/cache:rw,nosuid,nodev,noexec', '/candidate/dist:rw,nosuid,nodev,noexec',
      '/candidate/out:rw,nosuid,nodev,exec', '/tmp:rw,nosuid,nodev,noexec',
    ]);
  });

  const config = { candidate: ['src', 'lib/one.mjs'], writable: ['node_modules/.cache'],
    commands: [making('dist', 'src/gen'), { ...run, produces: ['dist'] }] };
  const start = { ...BASE, 'src/package.json': '{}', 'src/node_modules/x/index.js': '', 'src/deep/package.json': '{}',
    'src/gen/old.mjs': 'saved', 'src/judge.test.mjs': 'theirs', 'lib/one.mjs': '1', 'lib/two.mjs': '2',
    'test/theirs.mjs': 'theirs', 'README.md': 'r', 'package.json': '{"name":"theirs"}', 'dist/a.mjs': 'saved' };
  const protect = { 'package.json': '{}', 'test/cart.test.mjs': 'ours', 'src/judge.test.mjs': 'ours' };

  test('the candidate paths without package.json or node_modules, the protected files, the empty folders', async () => {
    const { result, plan, candidate } = await laid(config, { base: start, protect });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.deepEqual(listed(candidate),
      ['lib/one.mjs', 'package.json', 'src/a.ts', 'src/judge.test.mjs', 'test/cart.test.mjs']);
    assert.equal(readFileSync(path.join(candidate, 'src/judge.test.mjs'), 'utf8'), 'ours');
    assert.equal(readFileSync(path.join(candidate, 'package.json'), 'utf8'), '{}');
    for (const folder of ['dist', 'src/gen', 'node_modules/.cache']) {
      assert.deepEqual(readdirSync(path.join(candidate, folder)), [], folder);
    }
    const tmpfs = plan.createArgv.filter((value, i) => plan.createArgv[i - 1] === '--tmpfs');
    assert.deepEqual(tmpfs.slice(1), ['dist', 'src/gen', 'node_modules/.cache'].map((folder) =>
      `/candidate/${folder}:rw,nosuid,nodev,noexec,size=2147483648,uid=1000,gid=1000,mode=0755`));
    assert.equal(plan.createArgv[plan.createArgv.indexOf('--mount') + 1],
      `type=bind,src=${candidate},dst=/candidate,readonly`);
  });

  test('a protected file and a written folder win over a file, a folder or a link in the way', async () => {
    const { result, candidate } = await laid({ candidate: ['src'], commands: [making('src/out/gen')] }, {
      base: { ...BASE, 'src/out': 'a file', 'src/tests': 'a file', 'src/case.mjs/x': 'a folder' },
      links: { 'src/conf': '.' },
      protect: { 'src/tests/one.mjs': '1', 'src/case.mjs': '2', 'src/conf/c.json': '3' },
    });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.deepEqual(listed(candidate), ['src/a.ts', 'src/case.mjs', 'src/conf/c.json', 'src/tests/one.mjs']);
    assert.deepEqual(readdirSync(path.join(candidate, 'src/out/gen')), []);
  });

  test('links of the starting commit stay, under the same rules', async () => {
    const source = { candidate: ['src'], commands: [ok] };
    const good = await laid(source, { links: { 'src/link.ts': 'a.ts', 'other/link': '../src' } });
    assert.equal(good.result.status, 'passed', good.result.setupReason);
    assert.deepEqual(listed(good.candidate), ['src/a.ts', 'src/link.ts -> a.ts']);
    const out = await laid(source, { links: { 'src/link.ts': '../../x' } });
    assert.match(out.result.setupReason, /leaves the project/);
  });

  test('a name Git will not store among the protected files is named', async () => {
    const { result, plan } = await laid({ candidate: ['src'], commands: [ok] }, { protect: { 'git~1/x': 'x' } });
    assert.equal(result.status, 'setup_required', result.logs);
    assert.match(result.setupReason, /git~1\/x is a name Git cannot store/);
    assert.equal(plan, null);
  });

  // A disk that takes two spellings for one name: what the check would read is not what was listed.
  for (const [name, spelled, taken, options] of [
    ['a saved package.json in other letters', 'Package.json', 'package.json', { changes: { 'src/Package.json': '{}' } }],
    ['a saved node_modules with U+017F', 'node_module\u017f', 'node_modules',
      { changes: { 'src/node_module\u017f/x/index.js': '' } }],
    ['a written folder spelled like a protected one', 'Test', 'test',
      { protect: { 'test/x.mjs': '1' }, config: { candidate: ['src'], commands: [making('Test/out')] } }],
    ['two written folders of one name', 'Out', 'out', { config: { candidate: ['src'], commands: [making('out', 'Out')] } }],
  ]) {
    test(`never run over ${name}`, async () => {
      const { result, plan } = await laid(options.config ?? { candidate: ['src'], commands: [ok] }, options);
      if (!folds(spelled, taken)) return void assert.equal(result.status, 'passed', result.setupReason);
      assert.equal(result.status, 'setup_required', `${result.status} ${result.logs}`);
      assert.match(result.setupReason, /spelled differently/);
      assert.equal(plan, null);
    });
  }

  // The work was moved out from under `candidate`, or `candidate` is mistyped: nothing was looked at.
  test('a candidate path at which the project holds nothing refuses the run', async () => {
    for (const [candidate, changes, missing] of [
      [['sr'], undefined, 'sr'],
      [['src'], { 'src/a.ts': null, 'app/a.ts': 'broken\n' }, 'src'],
      [['src', 'src/a.ts', 'lib'], undefined, 'lib'],
    ]) {
      const { result, plan } = await laid({ candidate, commands: [ok] }, { changes });
      assert.equal(result.status, 'setup_required', result.logs);
      assert.ok(result.setupReason.includes(`holds nothing at ${missing}, which check.json names`), result.setupReason);
      assert.match(result.setupReason, /operator.*put it back/);
      assert.equal(plan, null);
    }
  });

  const whole = { candidate: ['src'], ignored: ['docs', 'README.md', 'src/package.json'], commands: [making('dist')] };
  const operators = { 'package.json': '{}', 'test/cart.test.mjs': 'ours' };
  const before = { ...BASE, 'src/b.ts': 'b', 'package.json': '{ }', 'test/cart.test.mjs': 'was', 'README.md': 'r' };
  const accounted = { 'src/a.ts': null, 'src/new.ts': 'n', 'package.json': '{"a":1}', 'test/cart.test.mjs': null,
    'README.md': 'R', 'docs/x.md': 'x', 'dist/x.js': 'x', 'src/package.json': '{}' };

  test('a run that looked at everything saved passes, and names what the operator\'s files replaced', async () => {
    const { result } = await laid(whole, { base: before, protect: operators, changes: accounted });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.equal(result.leftOut, undefined);
    assert.deepEqual(result.replaced, saidBy('dist/x.js', 'package.json', 'test/cart.test.mjs'));
  });

  test('a pass over only part of what was saved is incomplete, and a failure stays one', async () => {
    const changes = { ...accounted, 'app/cart.ts': 'broken', 'src/node_modules/y/index.js': 'y', 'lib.ts': null };
    const base = { ...before, 'lib.ts': 'l' };
    const left = saidBy('app/cart.ts', 'lib.ts', 'src/node_modules/y/index.js');
    for (const [exitCode, status, check] of [[0, 'incomplete', 'passed'], [1, 'failed', 'failed']]) {
      const { result } = await laid(whole, { base, protect: operators, changes, exitCode });
      assert.equal(result.status, status, result.setupReason);
      assert.deepEqual(result.checks, [{ checkId: 'check.shop', result: check, exitCode }]);
      assert.deepEqual(result.leftOut, left);
      assert.deepEqual(result.replaced, saidBy('dist/x.js', 'package.json', 'test/cart.test.mjs'));
      // A pass that became incomplete says why in words; a failure keeps its own.
      assert.match(result.reason, exitCode === 0
        ? /did not look at every saved file.*withdraw it.*maintains the check/
        : /^the check ended with exit code 1$/);
    }
  });

  test('a name with a direction character is written out in the lists', async () => {
    const { result } = await laid({ candidate: ['src'], commands: [ok] }, { changes: { 'app/a\u202eb': 'x' } });
    assert.equal(result.status, 'incomplete', result.setupReason);
    assert.deepEqual(result.leftOut.paths.map((entry) => entry.path), ['app/a\\u{202E}b']);
  });

  test('a saved file where a protected folder stands, or under a protected file, was not looked at', async () => {
    const { result } = await laid({ candidate: ['src'], commands: [ok] }, {
      protect: { 'src/tests/one.mjs': '1', 'src/case.mjs': '2' },
      changes: { 'src/tests': 'a file', 'src/case.mjs/x': 'a folder' },
    });
    assert.equal(result.status, 'incomplete', result.setupReason);
    assert.deepEqual(result.leftOut, saidBy('src/case.mjs/x', 'src/tests'));
  });

  // A saved file at a folder above what the check writes or the operator protects is not in the
  // project, so it may not count as looked at.
  for (const [name, command, guard, more, changes] of [
    ['a file at the parent of a produced folder', making('src/a/b/dist'), {}, {}, { 'src/a': 'a file' }],
    ['a file at a produced folder', making('src/a'), {}, {}, { 'src/a': 'a file' }],
    ['a file at the parent of a protected file', ok, { 'src/a/b/c.mjs': '1' }, {}, { 'src/a': 'a file' }],
    ['a deletion at the parent of a protected file', ok, { 'src/a/b.mjs': '1' }, { 'src/a': 'was' }, { 'src/a': null }],
  ]) {
    test(`not looked at: ${name}`, async () => {
      const { result } = await laid({ candidate: ['src'], commands: [command] },
        { protect: guard, base: { ...BASE, ...more }, changes });
      assert.equal(result.status, 'incomplete', result.setupReason);
      assert.deepEqual(result.leftOut, saidBy('src/a'));
    });
  }

  // The build empties the folder it produces into, so nobody looks at what was saved there.
  test("a saved file in a produced folder passes only as one the check's own output replaced", async () => {
    const { result } = await laid({ candidate: ['src'], ignored: ['dist/notes.md'],
      commands: [making('dist', 'src/generated')] }, { changes: { 'src/a.ts': 'export const a = 2;\n',
      'src/generated/hand.ts': 'syntax(\n', 'dist/release.sh': 'exit 1\n', 'dist/notes.md': 'x\n' } });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.deepEqual(result.replaced, saidBy('dist/release.sh', 'src/generated/hand.ts'));
    assert.equal(result.leftOut, undefined);
  });

  test('every saved path has exactly one fate, and the project and the lists say the same', async () => {
    const sweep = { candidate: ['src'], ignored: ['docs', 'src/package.json'], commands: [making('src/gen/out', 'dist')] };
    const guard = { 'package.json': '{}', 'src/judge.test.mjs': '1', 'src/tests/one.mjs': '1' };
    // No two of these are a file and a folder of one name; the cases above are those.
    const expected = {
      taken: ['src/a.ts', 'src/new.ts', 'src/b.ts'],
      replaced: ['package.json', 'src/judge.test.mjs'],
      built: ['dist/x.js', 'src/gen/out/y.js'],
      ignored: ['docs/x.md', 'src/package.json'],
      'left out': ['app/cart.ts', 'src/node_modules/z.js', 'src/tests'],
    };
    const changes = Object.fromEntries(Object.values(expected).flat().map((name) => [name, `${name} saved`]));
    changes['src/b.ts'] = null;
    const fate = fateOf({ ...sweep, produces: ['src/gen/out', 'dist'], folders: ['src/gen/out', 'dist'] },
      Object.keys(guard));
    const listedOnce = Object.values(expected).flat();
    assert.equal(new Set(listedOnce).size, listedOnce.length);
    for (const [where, names] of Object.entries(expected)) {
      for (const name of names) assert.equal(fate(name), where, name);
    }
    const { result, candidate } = await laid(sweep, { base: { ...BASE, 'src/b.ts': 'b' }, protect: guard, changes });
    assert.equal(result.status, 'incomplete', result.setupReason);
    assert.deepEqual(result.leftOut.paths.map((entry) => entry.path), expected['left out']);
    assert.deepEqual(result.replaced.paths.map((entry) => entry.path),
      [...expected.replaced, ...expected.built].toSorted());
    // As saved, or gone when deleted; and no saved bytes anywhere else.
    for (const [name, content] of Object.entries(changes)) {
      const file = path.join(candidate, name);
      const there = existsSync(file) && lstatSync(file).isFile() ? readFileSync(file, 'utf8') : null;
      if (expected.taken.includes(name)) assert.equal(there, content, name);
      else assert.notEqual(there, content, name);
    }
  });

  test('twenty paths are named, in byte order, each with everyone who saved it', () => {
    const fate = fateOf({ candidate: ['src'], produces: [], ignored: [], folders: [] }, []);
    const names = [...Array.from({ length: 25 }, (_, i) => `x/${String(i).padStart(2, '0')}`), 'Z', '\ufffd', '\u{1f600}'];
    const saved = names.flatMap((name) => [{ path: name, sessionId: 'session.b' }, { path: name, sessionId: 'session.a' },
      { path: name, sessionId: 'session.a' }]);
    const { leftOut } = unchecked(fate, saved);
    assert.equal(leftOut.count, 28);
    assert.deepEqual(leftOut.paths.map((entry) => entry.path), ['Z', ...names.slice(0, 19)]);
    assert.deepEqual(leftOut.paths[0].sessions, ['session.a', 'session.b']);
    assert.deepEqual(unchecked(fate, [{ path: '\u{1f600}', sessionId: 's' }, { path: '\ufffd', sessionId: 's' }])
      .leftOut.paths.map((entry) => entry.path), ['\ufffd', '\u{1f600}']);
  });

  test('without a check.json the assembled tree is what is mounted', async () => {
    const { result, plan, candidate } = await prepare({ ...BASE, 'package.json': '{}' });
    assert.equal(result.status, 'passed', result.setupReason);
    assert.deepEqual(listed(candidate), ['package.json', 'src/a.ts']);
    assert.equal(plan.createArgv.filter((value) => value === '--tmpfs').length, 1);
    assert.equal('leftOut' in result || 'replaced' in result, false);
  });
});

describe('what was saved is what is checked, or nothing is', () => {
  const refused = async (baseline, changes, reason, over) => {
    const { result, plan } = await prepare(baseline, changes, over);
    assert.equal(result.status, 'setup_required', `${result.status} ${result.logs}`);
    assert.match(result.setupReason, reason);
    assert.equal(plan, null);
    return result;
  };

  // Git leaves these out of the index, says so on stderr and exits 0.
  for (const name of ['src/git~1/x.test.mjs', 'git~1', 'src/.git./x', 'src/.GIT/x', 'src/.g\u200cit/x']) {
    test(`a saved file Git will not store is named: ${JSON.stringify(name)}`, async () => {
      await refused(BASE, { [name]: 'x\n' }, /is a file name Git cannot store.*rename it/);
    });
  }

  test('a file and a folder of one name do not lose a side, saved or over the starting commit', async () => {
    await refused(BASE, { x: '1\n', 'x/y': '2\n' }, /x is a file name Git cannot store, or one that is also used as a folder/);
    await refused(BASE, { 'src/a.ts/y': '2\n' }, /src\/a\.ts.*also used as a folder/);
    // Deleting the file first is how it becomes a folder.
    const { result } = await prepare(BASE, { 'src/a.ts': null, 'src/a.ts/y': '2\n' });
    assert.equal(result.status, 'passed', result.setupReason);
  });

  test('a starting commit that lists a name twice, as a file and a folder, or unstorably is refused', async () => {
    const dir = path.join(SCRATCH, 'crafted');
    execFileSync('git', ['init', '-q', dir]);
    const store = path.join(dir, '.git');
    const one = writeBlob(store, Buffer.from('1\n'));
    const inner = writeTree(store, [treeRecord('100644', 'z', writeBlob(store, Buffer.from('2\n')))]);
    for (const [records, reason] of [
      [[treeRecord('100644', 'f', one), treeRecord('100644', 'f', writeBlob(store, Buffer.from('3\n')))], /starting commit lists f twice/],
      [[treeRecord('100644', 'a', one), treeRecord('40000', 'a', inner)], /starting commit holds a/],
      // Names Git will not have in an index, the last only where HFS is protected.
      [[treeRecord('100644', 'git~1', one)], /starting commit holds git~1, which Git cannot store; whoever maintains/],
      [[treeRecord('40000', '.g\u200cit', inner)], /starting commit holds \.g\\u\{200C\}it\/z, which Git cannot store/],
    ]) {
      const tree = writeTree(store, records, { literally: true });
      const baseCommit = execFileSync('git', ['--git-dir', store, '-c', 'user.name=t', '-c', 'user.email=t@t',
        'commit-tree', tree, '-m', 'x']).toString().trim();
      execFileSync('git', ['--git-dir', store, 'update-ref', 'refs/heads/main', baseCommit]);
      await refused(null, { new: 'n\n' }, reason, { source: { repoPath: dir, baseCommit } });
    }
  });

  test('a file name in a reason is written out, so none of it acts where it is shown', async () => {
    const result = await refused(BASE, { 'a\u202eb\u009b/git~1': 'x\n' }, /a\\u\{202E\}b\\u\{9B\}/);
    assert.doesNotMatch(result.setupReason, /[\u202e\u009b]/);
  });
});

describe('the saved files folder is written by another process', () => {
  // The web server writes it; the checks service reads it. A link or a pipe put where a saved file
  // belongs must neither read something else nor hold this process for ever.
  for (const [what, plant] of [
    ['a link', (at, dir) => { writeFileSync(path.join(dir, 'elsewhere'), 'export const a = 2;\n'); symlinkSync(path.join(dir, 'elsewhere'), at); }],
    ['a pipe', (at) => execFileSync('mkfifo', [at])],
    ['a file over 1 MiB', (at) => writeFileSync(at, 'x'.repeat((1 << 20) + 1))],
  ]) {
    test(`${what} where a saved file belongs is refused`, { timeout: 20_000 }, async () => {
      const content = 'export const a = 2;\n';
      const { result, plan } = await prepare(BASE, { 'src/a.ts': content }, { tamper: (blobsDir) => {
        const at = path.join(blobsDir, sha256Hex(Buffer.from(content)));
        rmSync(at);
        plant(at, blobsDir);
      } });
      assert.equal(result.status, 'setup_required', result.logs);
      assert.match(result.setupReason, /incomplete/);
      assert.equal(plan, null);
    });
  }

  test('the container carries the label its owner gave', async () => {
    const { plan } = await prepare(BASE, undefined, { options: { containerLabel: 'io.cocurrent.checks=abc' } });
    assert.equal(plan.createArgv[plan.createArgv.indexOf('--label') + 1], 'io.cocurrent.checks=abc');
  });
});

describe('what a check that did not pass leaves behind', () => {
  const PRINTED = { start: Buffer.from('not ok'), end: null };
  const ran = (over) => () => ({ started: true, exitCode: 1, stdout: '', stderr: '', termination: null,
    truncated: false, containerId: 'fake', cleanupFailed: false, printed: PRINTED, outOfMemory: false, ...over });
  const resultOf = async (over, options = { keepPrinted: true }) =>
    (await prepare(BASE, undefined, { options: { containerRunner: ran(over), ...options } })).result;

  test('why, in words, with the limit where there is one; and what it printed', async () => {
    for (const [over, status, reason] of [
      [{}, 'failed', 'the check ended with exit code 1'],
      [{ exitCode: null, termination: 'timeout' }, 'incomplete', 'it ran out of time (the check may take 600 s)'],
      [{ outOfMemory: true }, 'failed', 'it ran out of memory (the check may use 4096 MiB)'],
      [{ exitCode: null, termination: 'killed' }, 'incomplete', 'it was stopped before it finished'],
      [{ exitCode: null, termination: 'cancelled' }, 'cancelled', 'it was stopped before it finished'],
    ]) {
      const result = await resultOf(over);
      assert.deepEqual([result.status, result.reason, result.printed], [status, reason, PRINTED]);
    }
  });

  test('a pass leaves neither, and only a caller that cleans it gets what was printed', async () => {
    const passed = await resultOf({ exitCode: 0, outOfMemory: true });
    assert.deepEqual([passed.status, passed.reason, passed.printed], ['passed', undefined, undefined]);
    const unasked = await resultOf({}, {});
    assert.deepEqual([unasked.status, unasked.printed], ['failed', undefined]);
  });

  test('a container that could not be removed is named in a field of its own', async () => {
    for (const over of [{}, { exitCode: 0 }]) {
      const result = await resultOf({ ...over, cleanupFailed: true, containerId: 'c0ffee' });
      assert.deepEqual([result.cleanupFailed, result.containerId], [true, 'c0ffee']);
    }
    const clean = await resultOf({ containerId: 'c0ffee' });
    assert.deepEqual([clean.cleanupFailed, clean.containerId], [undefined, undefined]);
  });

  test('both ends of the output are kept, and no more than those', () => {
    const small = outputEnds();
    small.add(Buffer.from('a'.repeat(20_000)));
    small.add(Buffer.from('b'.repeat(20_000)));
    assert.equal(small.printed().end, null);
    assert.equal(small.printed().start.toString(), 'a'.repeat(20_000) + 'b'.repeat(20_000));
    const long = outputEnds();
    long.add(Buffer.from('FIRST'));
    for (let i = 0; i < 1000; i += 1) long.add(Buffer.alloc(7_000, 'x'));
    long.add(Buffer.from('LAST'));
    const { start, end } = long.printed();
    assert.deepEqual([start.byteLength, end.byteLength], [12 << 10, 36 << 10]);
    assert.equal(start.subarray(0, 5).toString(), 'FIRST');
    assert.equal(end.subarray(-4).toString(), 'LAST');
    const once = outputEnds();
    once.add(Buffer.concat([Buffer.alloc(1 << 20, 'y'), Buffer.from('LAST')]));
    assert.equal(once.printed().end.byteLength, 36 << 10);
    assert.equal(once.printed().end.subarray(-4).toString(), 'LAST');
  });

  /** Several participants' changes over one starting commit; the container must never be planned. */
  async function combine(baseline, changesBySession) {
    const dir = path.join(SCRATCH, `run-${counter += 1}`);
    const source = createParticipantRepo(path.join(dir, 'baseline'), baseline);
    const ids = { projectId: 'proj.shop', epochId: 'epoch.1' };
    const snapshots = Object.entries(changesBySession).map(([sessionId, changes]) => {
      const blobsDir = path.join(dir, sessionId);
      mkdirSync(blobsDir, { recursive: true });
      const files = Object.entries(changes).map(([rel, content]) => {
        const bytes = Buffer.from(content);
        writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
        return { path: rel, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
      }).toSorted((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
      const manifest = {
        protocolVersion: '0.2.0', ...ids, sessionId, baseCommit: source.baseCommit,
        sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files,
      };
      manifest.manifestHash = manifestHash(manifest);
      return { manifest, blobsDir };
    });
    return runDemoCandidate({
      job: {
        policyVersion: '0.2.0', ...ids, baseCommit: source.baseCommit, specRevision: 1,
        checkProfileDigest: demoCheckProfileDigest(PROFILE), runnerImageDigest: IMAGE,
        imageIdentityKind: 'registry-manifest',
        participants: snapshots.map(({ manifest }) =>
          ({ sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: 1 })),
      },
      attemptId: `gate-${counter}`, snapshots, baselineRepository: source.repoPath,
      privateRoot: path.join(dir, 'private'), trustedRoot: TRUSTED, trustedInventory: INVENTORY,
      profile: PROFILE, imageRef: REF, containerRunner: () => assert.fail('a conflict has nothing to run'),
    });
  }

  test('a conflict names each file that clashes and whose saved work touches it, at most 20', async () => {
    const names = Array.from({ length: 23 }, (_, i) => `src/f${String(i).padStart(2, '0')}.ts`);
    const all = (text) => Object.fromEntries(names.map((name) => [name, text]));
    const result = await combine(all('0\n'), {
      'session.a': { ...all('a\n'), 'src/only-a.ts': 'x\n' }, 'session.b': all('b\n'), 'session.c': { 'src/c.ts': 'c\n' },
    });
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'the saved work clashes, so it cannot be combined');
    assert.deepEqual(result.clashes, names.slice(0, 20)
      .map((name) => ({ path: name, sessions: ['session.a', 'session.b'] })));
    assert.equal(result.moreClashes, 3);
  });

  test('a file against a folder is named as it was saved, and control characters are written out', async () => {
    const result = await combine({ 'src/a.ts': '1\n' }, {
      'session.a': { 'lib\u202e': 'a file\n' }, 'session.b': { 'lib\u202e/x.ts': 'in a folder\n' },
    });
    assert.equal(result.status, 'conflict', result.setupReason);
    assert.deepEqual(result.clashes, [{ path: 'lib\\u{202E}', sessions: ['session.a', 'session.b'] }]);
  });
});

// The real container runner, with a `docker` of our own first on PATH: no daemon is asked.
describe('a Docker that drops is not the work\'s result', () => {
  /** `start` and `inspect` are shell lines; `down` in them makes every later question fail. */
  async function withDocker({ start, inspect, rm = 'exit 0', profile = PROFILE }) {
    const bin = mkdtempSync(path.join(SCRATCH, 'docker-'));
    const asked = path.join(bin, 'asked');
    writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${asked}'
once() { [ -e '${bin}/once' ] && return 1; : > '${bin}/once'; }
down() { : > '${bin}/down'; }
[ -e '${bin}/down' ] && { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
case "$1" in
  info) echo ${profile.limits.platform} ;;
  image) echo '${profile.limits.platform} {}' ;;
  create) echo c0ffee ;;
  start) ${start} ;;
  inspect) ${inspect} ;;
  stop) exit 0 ;;
  rm) ${rm} ;;
esac
`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      const { result } = await prepare(BASE, undefined, { profile, options: { profile, containerRunner: undefined } });
      return { result, asked: readFileSync(asked, 'utf8').split('\n') };
    } catch (error) {
      error.asked = readFileSync(asked, 'utf8').split('\n');
      throw error;
    } finally {
      process.env.PATH = before;
    }
  }

  for (const [name, docker, said] of [
    ['the daemon is gone in the middle of a run', { start: 'down; exit 1', inspect: 'exit 1' }, /not answering/],
    ['a container does not start for Docker\'s own reason',
      { start: "echo 'Error response from daemon: failed to set up container networking' >&2; exit 1",
        inspect: "echo 'created 128 false false'" }, /networking/],
    ['the attach ends while the container still runs', { start: 'exit 1', inspect: "echo 'running 0 true false'" },
      /running/],
  ]) {
    test(`thrown, to be tried again: ${name}`, async () => {
      await assert.rejects(withDocker(docker), (error) => {
        assert.match(error.message, /Docker did not run the check to its end/);
        assert.match(error.message, said);
        return true;
      });
    });
  }

  test('an image without Node, an exit of the check and its time limit stay results', async () => {
    const noNode = await withDocker({
      start: 'echo \'exec: "/usr/local/bin/node": no such file or directory\' >&2; exit 127',
      inspect: "echo 'created 127 false false'" });
    assert.equal(noNode.result.status, 'incomplete');
    assert.match(noNode.result.reason, /no Node/);
    const ran = await withDocker({ start: 'exit 1', inspect: "echo 'exited 1 false false'" });
    assert.equal(ran.result.status, 'failed');
    const slow = { ...PROFILE, limits: { ...PROFILE.limits, timeoutMs: 3_000 } };
    const late = await withDocker({ start: 'exec sleep 30', inspect: 'exit 1', profile: slow });
    assert.equal(late.result.status, 'incomplete');
    assert.match(late.result.reason, /ran out of time/);
    assert.ok(late.asked.includes('rm -f c0ffee'));
  });

  test('a time limit reached while Docker answers nothing is Docker\'s fault', async () => {
    const slow = { ...PROFILE, limits: { ...PROFILE.limits, timeoutMs: 3_000 } };
    await assert.rejects(withDocker({ start: 'down; exec sleep 30', inspect: 'exit 1', profile: slow }),
      /Docker did not run the check to its end/);
  });

  const running = { start: 'exit 1', inspect: "echo 'running 0 true false'" };
  const thrown = async (docker) => withDocker(docker).then(() => assert.fail('a result was returned'), (error) => error);

  test('what the project printed is in no error, only what Docker itself said', async () => {
    const MARKER = 'printed-by-the-project';
    for (const docker of [
      { start: `down; echo ${MARKER} >&2; exit 1`, inspect: 'exit 1' },
      { ...running, start: `echo ${MARKER} >&2; exit 1` },
    ]) {
      const error = await thrown(docker);
      assert.match(error.message, /Docker did not run the check to its end/);
      assert.doesNotMatch(error.message, new RegExp(MARKER));
    }
  });

  test('a container that is not removed at once is tried again before the error leaves', async () => {
    const error = await thrown({ ...running, rm: 'once && { echo busy >&2; exit 1; }; exit 0' });
    assert.equal(error.asked.filter((line) => line === 'rm -f c0ffee').length, 2);
    assert.equal(error.cleanupFailed, undefined);
  });

  test('a container that cannot be removed is named, and removed before the next run starts', async () => {
    const error = await thrown({ ...running, rm: 'echo busy >&2; exit 1' });
    assert.deepEqual([error.cleanupFailed, error.containerId], [true, 'c0ffee']);
    const next = await withDocker({ start: 'exit 0', inspect: "echo 'exited 0 false false'" });
    assert.equal(next.result.status, 'passed');
    const [first] = next.asked.filter((line) => /^(rm|create)/.test(line));
    assert.equal(first, 'rm -f c0ffee');
  });
});
