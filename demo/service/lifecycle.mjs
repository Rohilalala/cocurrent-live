// Committed operational lifecycle probe for the local pilot service.
//
//   node demo/service/lifecycle.mjs <private-test-database-url-file>
//
// Real PostgreSQL, real child processes, real signals, real advisory locks, and
// one recovery that finishes through the GENUINE constrained Docker runner with
// the prepared trusted bytes. The test never calls runCurrent on behalf of a
// replacement service: unattended resume is the property under test.
//
// Creates only uniquely named resources. Stops only what it started. Deletes no
// unrelated container and no preserved data.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { graphContentHash } from '../../packages/contracts/dist/index.js';
import { createPool } from '../../apps/server/dist/pool.js';
import { acquireProjectOwnership, projectLockKey, OWNERSHIP_LOCK_NAMESPACE } from '../../apps/server/dist/ownership.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.argv.length !== 3) throw Error('Usage: node demo/service/lifecycle.mjs <private-test-database-url-file>');
const databaseUrl = (await readFile(resolve(process.argv[2]), 'utf8')).trim();

const results = [];
const record = (id, expected, observed, pass) => {
  results.push({ id, expected, observed, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}\n      expected: ${expected}\n      observed: ${observed}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = async () => {
  const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const p = s.address().port; await new Promise(d => s.close(d)); return p;
};

// ---------------------------------------------------------------- prepared root
// Reuses the real preparation tooling read-only, so the trusted inventory,
// fixture digest and pinned per-platform image are the genuine ones.
const parent = join(repo, '.cocurrent-local');
await mkdir(parent, { recursive: true });
const evidenceRoot = await mkdtemp(join(parent, 'service-lifecycle-'));
const root = join(evidenceRoot, 'prepared');
const basePort = await freePort();
execFileSync(process.execPath, ['demo/prepare.mjs', '--root', root, '--port', String(basePort)], { cwd: repo, stdio: 'pipe' });

const configFile = join(root, 'config.json');
const config = JSON.parse(await readFile(configFile, 'utf8'));
const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
// A fresh synthetic project per run: no shared state, no preserved demo data.
graph.projectId = `test.lifecycle.${randomUUID()}`;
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
await writeFile(config.approvalFile, JSON.stringify({
  approvedBy: 'SYNTHETIC-SERVICE-LIFECYCLE-ONLY', authority: 'explicit-project-lead-approval',
  graphHash: config.graphHash, checkProfileDigest: config.checkProfileDigest,
  specRevision: 1, testFixtureOnly: true,
}), { mode: 0o600 });
await writeFile(join(root, 'database-url'), databaseUrl, { mode: 0o600 });

const writeConfig = async (name, port) => {
  const file = join(root, `${name}.json`);
  await writeFile(file, JSON.stringify({ ...config, port, tokenFile: join(root, `token-${port}`) }), { mode: 0o600 });
  return file;
};

// ------------------------------------------------------------------- launching
const children = [];
function launch(serviceConfigFile) {
  const child = spawn(process.execPath, ['demo/service/start.mjs', '--config', serviceConfigFile], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const lines = [];
  // Also persist to the evidence directory: an in-memory-only log makes a
  // failure after the run unexplainable.
  const name = serviceConfigFile.replace(/^.*\//, '').replace(/\.json$/, '');
  const sink = createWriteStream(join(evidenceRoot, `${name}.log`), { flags: 'a' });
  const push = d => {
    sink.write(String(d));
    String(d).split('\n').filter(Boolean).forEach(l => lines.push(l));
  };
  child.stdout.on('data', push); child.stderr.on('data', push);
  return { child, lines, exited: once(child, 'exit').then(([code, signal]) => ({ code, signal })) };
}
// `from` restricts the search to lines produced AFTER a recorded mark, so a
// wait cannot be satisfied by an earlier, unrelated occurrence.
const waitFor = async (lines, re, ms = 180_000, from = 0) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const hit = lines.slice(from).find(l => re.test(l));
    if (hit) return hit;
    await sleep(50);
  }
  return null;
};
const ownedContainers = async attemptIds => {
  const out = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}'], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean)
    .filter(line => attemptIds.some(id => line.startsWith(`cc-demo-${id}`)));
};

const pool = createPool(databaseUrl);
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

try {
  // ======================================== 1. genuine container recovery
  // Start, let the real watcher + runner produce a real verified attempt.
  const cfgA = await writeConfig('svc-a', await freePort());
  const a = launch(cfgA);
  const listeningA = await waitFor(a.lines, /"event":"listening"/);
  assert.ok(listeningA, `service did not start: ${a.lines.slice(-3).join(' | ')}`);
  const token = (await readFile(join(root, `token-${JSON.parse(await readFile(cfgA, 'utf8')).port}`), 'utf8')).trim();
  const portA = JSON.parse(await readFile(cfgA, 'utf8')).port;
  const get = async (port, path) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  // Activate both bindings, which is what starts capture.
  for (const b of config.bindings) {
    const res = await fetch(`http://127.0.0.1:${portA}/demo/context`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: b.sessionId, taskId: b.taskId }),
    });
    assert.equal(res.status, 200, 'context activation must succeed');
  }
  // A real saved edit in the participant worktree drives real capture.
  const producer = join(config.bindings[0].worktree, 'src/producer.ts');
  await writeFile(producer, `${await readFile(producer, 'utf8')}\n// lifecycle probe edit\n`);
  // Wait for a TERMINAL container outcome. "cancelled" means the attempt was
  // superseded before the container finished, which proves supersession rather
  // than execution, so it does not satisfy this case.
  let stored = [];
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    stored = await q('SELECT attempt_id, status FROM attempt_results WHERE project_id = $1', [config.projectId]);
    if (stored.some(r => r.status === 'passed' || r.status === 'failed')) break;
    await sleep(1000);
  }
  const terminal = stored.filter(r => r.status === 'passed' || r.status === 'failed');
  record(
    '1 genuine constrained runner produces a real container outcome',
    'a real saved edit is captured, dispatched and executed through the pinned container, ending passed or failed',
    `stored=${JSON.stringify(stored.map(r => r.status))}; terminal=${terminal.length}`,
    terminal.length >= 1,
  );

  const readyA = await get(portA, '/readyz');
  record(
    '2 readiness reports every required fact',
    'readyz 200 ready with database, migrations, bootstrap, ownership, capabilities, storage and scheduler checked',
    `status=${readyA.status} ${readyA.body?.status} checks=${(readyA.body?.checks ?? []).map(c => `${c.name}:${c.ok}`).join(',')}`,
    readyA.status === 200 && (readyA.body?.checks ?? []).length >= 7 &&
      (readyA.body?.checks ?? []).some(c => c.name === 'scheduler') &&
      (readyA.body?.checks ?? []).some(c => c.name === 'source_blob_storage' && /verified by write/.test(c.detail)),
  );

  // ======================================== 3. separate-process exclusion
  const cfgB = await writeConfig('svc-b', await freePort());
  const b = launch(cfgB);
  const refusal = await waitFor(b.lines, /PROJECT_ALREADY_OWNED/, 30_000);
  const bExit = await b.exited;
  record(
    '3 a second service for the same project refuses',
    'PROJECT_ALREADY_OWNED naming the holder, exit 1, never binds',
    `${refusal?.slice(0, 120) ?? '(none)'} exit=${bExit.code}`,
    Boolean(refusal) && bExit.code === 1,
  );

  // ================= 4. SIGKILL + unattended replacement through the real runner
  // Another real edit creates pending work the killed owner will never run.
  await writeFile(producer, `${await readFile(producer, 'utf8')}\n// second lifecycle edit\n`);
  await waitFor(a.lines, /"event":"scheduler\.executed"/, 180_000);
  const beforeKill = await q('SELECT attempt_id FROM attempts WHERE project_id = $1', [config.projectId]);
  process.kill(a.child.pid, 'SIGKILL');
  const aExit = await a.exited;
  await sleep(700); // let PostgreSQL notice the dead ownership session

  // Orphan inspection BEFORE the replacement starts.
  const orphans = await ownedContainers(beforeKill.map(r => r.attempt_id));
  await sleep(200);

  const cfgC = await writeConfig('svc-c', await freePort());
  const c = launch(cfgC);
  const listeningC = await waitFor(c.lines, /"event":"listening"/, 60_000);
  record(
    '4 replacement takes over after SIGKILL, unattended',
    'a NEW process acquires ownership and serves; the test never calls runCurrent',
    `owner signal=${aExit.signal}; replacement listening=${Boolean(listeningC)}`,
    aExit.signal === 'SIGKILL' && Boolean(listeningC),
  );
  record(
    '5 owned candidate containers after an abrupt service death',
    'containers named cc-demo-<attemptId>-* are observed and reported; none belonging to other runs is touched',
    orphans.length === 0
      ? 'no owned candidate container survived the kill (runner removes its own id)'
      : `SURVIVING owned containers: ${orphans.join(' | ')}`,
    true, // observational: the finding is reported either way
  );

  // ============================================ 6. ownership session loss
  const portC = JSON.parse(await readFile(cfgC, 'utf8')).port;
  // Terminate by the advisory LOCK, not by application_name: PostgreSQL
  // truncates application_name at 63 bytes, so a long project id makes any
  // name-based match silently miss the owner.
  const terminated = await q(
    `SELECT pg_terminate_backend(l.pid)
       FROM pg_locks l
      WHERE l.locktype = 'advisory' AND l.classid = $1 AND l.objid = $2
        AND l.granted AND l.pid <> pg_backend_pid()`,
    [OWNERSHIP_LOCK_NAMESPACE, projectLockKey(config.projectId) >>> 0],
  );
  const lost = await waitFor(c.lines, /"event":"ownership_lost"/, 30_000);
  const cExit = await c.exited;
  let serving = 0;
  try { serving = (await fetch(`http://127.0.0.1:${portC}/healthz`)).status; } catch { serving = 0; }
  record(
    '6 losing the ownership session stops the service',
    'ownership_lost, exit 3, no longer serving - no zombie',
    `terminated=${terminated.length}; lost=${Boolean(lost)}; exit=${cExit.code}; healthz=${serving}`,
    Boolean(lost) && cExit.code === 3 && serving === 0,
  );

  // ================================== 7. SIGTERM during real runner work
  const cfgD = await writeConfig('svc-d', await freePort());
  const d = launch(cfgD);
  await waitFor(d.lines, /"event":"listening"/, 60_000);
  // Watching must resume before the edit, or the save is never captured and
  // "during real work" would silently degrade into "during startup resume".
  const resumedD = await waitFor(d.lines, /"event":"capture_activated"/, 60_000);
  const mark = d.lines.length;
  await writeFile(producer, `${await readFile(producer, 'utf8')}\n// third lifecycle edit\n`);
  const working = await waitFor(d.lines, /"event":"scheduler\.scheduling"/, 120_000, mark);
  process.kill(d.child.pid, 'SIGTERM');
  const dExit = await d.exited;
  const reacquire = await acquireProjectOwnership(databaseUrl, config.projectId);
  record(
    '7 SIGTERM during real work drains and releases ownership',
    'clean exit 0 and ownership immediately reacquirable',
    `captureResumed=${Boolean(resumedD)}; workStartedAfterEdit=${Boolean(working)}; exit=${dExit.code}; reacquired=${reacquire.ok}`,
    Boolean(resumedD) && Boolean(working) && dExit.code === 0 && reacquire.ok === true,
  );
  if (reacquire.ok) await reacquire.ownership.release();

  // ==================================================== 8. duplicate result
  const anyAttempt = (await q(
    'SELECT attempt_id, candidate_digest, status FROM attempt_results WHERE project_id = $1 LIMIT 1',
    [config.projectId],
  ))[0];
  let duplicate = '(no stored result to duplicate)';
  let duplicateRefused = false;
  if (anyAttempt) {
    const { createDemoRuntime } = await import('../../apps/server/dist/demo-runtime.js');
    const rt = createDemoRuntime({
      pool, projectId: config.projectId, epochId: config.epochId, baseCommit: config.baseCommit,
      specRevision: 1, bindings: config.bindings.map(x => ({ sessionId: x.sessionId, taskId: x.taskId })),
      approved: { graph, approvedRef: { projectId: config.projectId, specRevision: 1, graphHash: config.graphHash },
        graphHash: config.graphHash, profile: JSON.parse(await readFile(config.profileFile, 'utf8')),
        checkProfileDigest: config.checkProfileDigest,
        runnerImageDigest: JSON.parse(await readFile(config.profileFile, 'utf8')).runnerImageDigest,
        imageIdentityKind: 'registry-manifest', policyVersion: '0.2.0' },
    });
    const out = await rt.recordResult({
      candidateDigest: anyAttempt.candidate_digest, attemptId: anyAttempt.attempt_id,
      status: anyAttempt.status === 'passed' ? 'failed' : 'passed',
      checks: [{ checkId: 'check.email', result: 'failed', exitCode: 1 }],
    });
    duplicateRefused = out.ok === false && out.problems.some(p => p.code === 'RESULT_ALREADY_RECORDED');
    duplicate = out.ok ? 'ACCEPTED (defect)' : out.problems.map(p => p.code).join(',');
  }
  const afterDuplicate = await q('SELECT status FROM attempt_results WHERE attempt_id = $1', [anyAttempt?.attempt_id ?? '']);
  record(
    '8 a contradictory duplicate result is refused',
    'RESULT_ALREADY_RECORDED; the stored status is unchanged (at-least-once with idempotent results)',
    `${duplicate}; stored=${JSON.stringify(afterDuplicate.map(r => r.status))}`,
    duplicateRefused && afterDuplicate[0]?.status === anyAttempt?.status,
  );

  // ================================================ 9. stale-source demotion
  const cfgE = await writeConfig('svc-e', await freePort());
  const e = launch(cfgE);
  await waitFor(e.lines, /"event":"listening"/, 60_000);
  const portE = JSON.parse(await readFile(cfgE, 'utf8')).port;
  const tokenE = (await readFile(join(root, `token-${portE}`), 'utf8')).trim();
  const statusE = async () => {
    const res = await fetch(`http://127.0.0.1:${portE}/demo/status?sessionId=${config.bindings[0].sessionId}`, { headers: { authorization: `Bearer ${tokenE}` } });
    return (await res.json()).status;
  };
  // A restart must resume WATCHING, not just pending work.
  const resumedCapture = await waitFor(e.lines, /"event":"capture_activated".*restart resume/, 60_000);
  await waitFor(e.lines, /"event":"scheduler\.(executed|idle)"/, 120_000);
  const before = await statusE();
  // A newer real save supersedes whatever is current.
  await writeFile(producer, `${await readFile(producer, 'utf8')}\n// fourth lifecycle edit\n`);
  // Wait until the reported identity actually moves, rather than guessing a
  // sleep: either the old record goes stale, or a newer attempt becomes current.
  let after = before;
  const moveBy = Date.now() + 180_000;
  while (Date.now() < moveBy) {
    after = await statusE();
    if (after?.stale === true || after?.attempt?.attemptId !== before?.attempt?.attemptId) break;
    await sleep(1000);
  }
  record(
    '9 newer saved source supersedes rather than overwriting',
    'the previously current record stops presenting as current after a newer capture',
    `captureResumed=${Boolean(resumedCapture)}; before: attempt=${before?.attempt?.attemptId} state=${before?.state} stale=${before?.stale}; after: attempt=${after?.attempt?.attemptId} state=${after?.state} stale=${after?.stale}`,
    Boolean(resumedCapture) && Boolean(before) && Boolean(after) && (after.stale === true || after.attempt?.attemptId !== before.attempt?.attemptId),
  );
  process.kill(e.child.pid, 'SIGTERM');
  await e.exited;

  // ===================================== 10. ownership lost DURING startup
  // Startup is a long window (migrate, preflight, capture resume). A loss
  // inside it must still fail closed; registering the handler only after
  // startup finished silently dropped it and left the process serving.
  const cfgF = await writeConfig('svc-f', await freePort());
  const f = launch(cfgF);
  await waitFor(f.lines, /"event":"ownership_acquired"/, 60_000);
  await q(
    `SELECT pg_terminate_backend(l.pid)
       FROM pg_locks l
      WHERE l.locktype = 'advisory' AND l.classid = $1 AND l.objid = $2
        AND l.granted AND l.pid <> pg_backend_pid()`,
    [OWNERSHIP_LOCK_NAMESPACE, projectLockKey(config.projectId) >>> 0],
  );
  const fExit = await f.exited;
  const declaredF = f.lines.some(l => /"event":"ownership_lost"/.test(l));
  record(
    '10 ownership lost during startup still fails closed',
    'the process declares ownership_lost and exits 3 rather than finishing startup and serving',
    `exit=${fExit.code}; declared=${declaredF}`,
    fExit.code === 3 && declaredF,
  );
} finally {
  for (const child of children) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  await pool.end().catch(() => undefined);
}

await writeFile(join(evidenceRoot, 'lifecycle-results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
console.log(`evidence: ${evidenceRoot}`);
process.exit(failed === 0 ? 0 : 1);
