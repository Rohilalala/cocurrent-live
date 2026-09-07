// Explicit integration test: PostgreSQL, service child, real watcher and Docker.
// Uses a fresh synthetic project, never human approval or a native model.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { graphContentHash } from '../../packages/contracts/dist/index.js';
import { createDemoClient } from '../../packages/adapters/dist/index.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.argv.length !== 3) throw Error('Usage: node demo/service/integration.mjs <private-test-database-url-file>');
const databaseFile = resolve(process.argv[2]);
const parent = join(repo, '.cocurrent-local');
await mkdir(parent, { recursive: true });
const evidenceRoot = await mkdtemp(join(parent, 'service-integration-'));
const root = join(evidenceRoot, 'prepared');
const socket = createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise(done => socket.close(done));
execFileSync(process.execPath, ['demo/prepare.mjs', '--root', root, '--port', String(port)], { cwd: repo, stdio: 'pipe' });
const configFile = join(root, 'config.json');
const config = JSON.parse(await readFile(configFile, 'utf8'));
const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
graph.projectId = `test.service.${randomUUID()}`;
config.projectId = graph.projectId;
config.projectName = graph.projectId;
config.graphHash = graphContentHash(graph);
config.bindings = config.bindings.map(b => ({ ...b, projectId: graph.projectId }));
config.capabilities = Object.fromEntries([
  ['runDemoCandidate', 'apps/runner/src/demo-runner.ts'],
  ['startDemoCapture', 'apps/companion/demo/index.mjs'],
  ['projectDemoStatus', 'packages/analysis/dist/index.js'],
].map(([name, file]) => [name, { module: pathToFileURL(join(repo, file)).href, export: name }]));
await writeFile(config.graphFile, JSON.stringify(graph));
await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
await writeFile(config.approvalFile, JSON.stringify({ approvedBy: 'SYNTHETIC-SERVICE-INTEGRATION-ONLY',
  authority: 'explicit-project-lead-approval', graphHash: config.graphHash,
  checkProfileDigest: config.checkProfileDigest, specRevision: 1, testFixtureOnly: true }), { mode: 0o600 });
await writeFile(join(root, 'database-url'), await readFile(databaseFile), { mode: 0o600 });
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function participantState() {
  return Promise.all(config.bindings.map(async b => ({ head: git(b.worktree, ['rev-parse', 'HEAD']),
    refs: git(b.worktree, ['show-ref']), index: digest(await readFile(git(b.worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']))) })));
}
const before = await participantState();
const checks = [];
let child, exited, logs = '';
const delay = ms => new Promise(done => setTimeout(done, ms));
const record = (name, detail = {}) => { checks.push({ name, ...detail }); console.log(JSON.stringify(checks.at(-1))); };
async function start() {
  child = spawn(process.execPath, ['demo/service/start.mjs', '--config', configFile], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(child, 'exit');
  logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { logs = (logs + bytes).slice(-16000); });
  const deadline = Date.now() + 15000;
  while (!logs.includes('"event":"listening"')) {
    if (child.exitCode !== null || Date.now() > deadline) throw Error(`Service startup failed: ${logs}`);
    await delay(50);
  }
}
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  if (exited) await exited;
}
const clients = config.bindings.map(binding => createDemoClient({ baseUrl: `http://127.0.0.1:${port}`, tokenFile: config.tokenFile, binding }));
async function state(expected, previous) {
  const deadline = Date.now() + 25000;
  let last;
  while (Date.now() < deadline) {
    const response = await clients[0].status();
    assert.equal(response.kind, 'status');
    last = response.status;
    if (last.projection?.state === expected && (!previous || last.attempt.attemptId !== previous)) return last;
    if (last.result?.status === 'setup_required') throw Error(`Real runner refused: ${last.result.setupReason}`);
    await delay(100);
  }
  throw Error(`Missing ${expected}: ${JSON.stringify(last)}; service: ${logs}`);
}
try {
  await start();
  const readiness = await fetch(`http://127.0.0.1:${port}/readyz`);
  assert.equal(readiness.status, 200);
  assert.equal((await readiness.json()).ready, true);
  for (const client of clients) assert.equal((await client.context()).kind, 'context_ready');
  record('same-service readiness and both authenticated context activations');
  const initial = await state('current_passed');
  record('real saved source passes through the operational service and constrained runner', { attempt: initial.attempt });
  const producer = join(config.bindings.find(b => b.taskId === 'task.api').worktree, 'src/producer.ts');
  const compatible = await readFile(producer, 'utf8');
  const broken = compatible.replace(', email: request.email', '');
  assert.notEqual(broken, compatible);
  await writeFile(producer, broken);
  const failed = await state('current_failed', initial.attempt.attemptId);
  assert.ok(failed.projection.findings.some(f => f.affectedIds.includes('ctr.email') && f.affectedIds.includes('req.email')));
  record('incompatible save fails and identifies its requirement and contract', { attempt: failed.attempt });
  await writeFile(producer, compatible);
  const repaired = await state('current_passed', failed.attempt.attemptId);
  assert.ok(repaired.historical.some(h => h.attemptId === failed.attempt.attemptId && h.status === 'failed'));
  assert.ok(repaired.projection.unverifiedAcceptanceIds.includes('ac.manual'));
  record('saved repair passes with prior failure history and manual criteria unverified', { attempt: repaired.attempt });
  const doctor = execFileSync(process.execPath, ['demo/doctor.mjs', '--config', configFile, '--running', '--json'], { cwd: repo, encoding: 'utf8' });
  const report = JSON.parse(doctor);
  assert.equal(report.verdict, 'READY');
  assert.equal(report.checks.find(c => c.id === 'server.readyz').status, 'pass');
  record('read-only doctor observes the integrated service readiness and auth guard', { passed: report.passed, unknown: report.unknown });
  await stop();
  assert.equal(child.exitCode, 0);
  await start();
  const restarted = await clients[0].status();
  assert.equal(restarted.kind, 'status');
  assert.equal(restarted.status.attempt.attemptId, repaired.attempt.attemptId);
  assert.deepEqual(await participantState(), before);
  record('graceful restart preserves persisted evidence and participant Git state');
} finally {
  await stop();
  await writeFile(join(evidenceRoot, 'evidence.json'), JSON.stringify({ sourceCommit: git(repo, ['rev-parse', 'HEAD']),
    scope: 'Mac ARM64; synthetic project approval; real service/HTTP/PostgreSQL/watcher/Git/Docker; no native model or Legion execution', checks }, null, 2));
  console.log(JSON.stringify({ evidenceRoot, checks: checks.length }));
}
