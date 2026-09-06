// Explicit PostgreSQL integration test. Injected runners test orchestration only;
// these results are never evidence of actual candidate/container execution.
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { buildDemoServer, issueDemoToken } from '../apps/server/dist/demo-server.js';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPool } from '../apps/server/dist/pool.js';
import { migrate } from '../apps/server/dist/migrate.js';
import { createDemoRuntime } from '../apps/server/dist/demo-runtime.js';
import { signManifest } from '../packages/contracts/dist/index.js';
import { projectDemoStatus } from '../packages/analysis/dist/index.js';
const root = resolve(process.argv[2]);
const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));
const profile = JSON.parse(await readFile(config.profileFile, 'utf8'));
const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
const pool = createPool((await readFile(join(root, 'database-url'), 'utf8')).trim());
const checks = [];
const check = (name, passed, actual) => checks.push({ name, passed, actual });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
  await migrate(pool);
  async function setup(runner, projector) {
    const projectId = `test.${randomUUID()}`;
    await pool.query('INSERT INTO projects (id,name,lead_member_id,epoch_id) VALUES ($1,$1,$2,$3)', [projectId, 'lead.integration', 'epoch.demo']);
    const runtime = createDemoRuntime({ pool, projectId, epochId: 'epoch.demo', baseCommit: config.baseCommit, specRevision: 1,
      bindings: config.bindings, approved: { graph: {}, approvedRef: {}, profile, checkProfileDigest: config.checkProfileDigest, runnerImageDigest: profile.runnerImageDigest, imageIdentityKind: 'registry-manifest', policyVersion: '0.2.0' },
      runDemoCandidate: runner, projectDemoStatus: projector });
    async function capture(sessionId, sequence) {
      const manifest = signManifest({ protocolVersion: '0.2.0', projectId, sessionId, epochId: 'epoch.demo', baseCommit: config.baseCommit, sequence, specRevision: 1, intentRevision: 1, files: [] });
      const result = await runtime.ingestSnapshot({ manifest, blobsDir: join(root, 'empty-test-blobs') });
      if (!result.ok) throw new Error(JSON.stringify(result));
    }
    await capture('session.api', 1);
    await capture('session.ui', 1);
    await runtime.prepareCurrent();
    return { runtime, capture };
  }
  const outcome = (input, status = 'failed') => ({ attemptId: input.attemptId, candidateDigest: input.digest ?? input.jobDigest, status, checks: [{ checkId: 'check.email', result: status, exitCode: status === 'passed' ? 0 : 1 }] });
  const { candidateDigest } = await import('../packages/contracts/dist/index.js');
  let active = 0, maxActive = 0, calls = 0, entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const concurrency = await setup(async input => {
    calls++; active++; maxActive = Math.max(maxActive, active);
    if (calls === 1) { entered(); await gate; } else await delay(20);
    active--;
    return outcome({ ...input, digest: candidateDigest(input.job) });
  });
  const first = concurrency.runtime.runCurrent();
  await started;
  const second = concurrency.runtime.runCurrent(), third = concurrency.runtime.runCurrent();
  release();
  await Promise.all([first, second, third]);
  await concurrency.runtime.runCurrent();
  check('one worker and no completed-attempt rerun', maxActive === 1 && calls === 1, { maxActive, calls });

  let exactInputs = false;
  const exact = await setup(async input => {
    exactInputs = input.job.participants.every(p => input.snapshots.some(s => s.manifest.sessionId === p.sessionId && s.manifest.sequence === p.sequence && s.manifest.manifestHash === p.manifestHash));
    return outcome({ ...input, digest: candidateDigest(input.job) });
  });
  await exact.capture('session.api', 2);
  await exact.runtime.runCurrent();
  check('runner inputs match dispatched job after newer capture', exactInputs, { exactInputs });

  let projectionInput;
  const stale = await setup(async input => outcome({ ...input, digest: candidateDigest(input.job) }), input => { projectionInput = input; return {}; });
  const old = await stale.runtime.buildJob();
  const oldAttempt = (await stale.runtime.prepareCurrent()).attemptId;
  await stale.capture('session.api', 2);
  await stale.runtime.prepareCurrent();
  const oldResult = outcome({ attemptId: oldAttempt, digest: candidateDigest(old.job) });
  await stale.runtime.recordResult(oldResult);
  check('historical projection receives real current identity and old source', projectionInput.currentIdentity.attemptId !== oldAttempt && projectionInput.sourcePosition.sequences['session.api'] === 1, { currentIdentity: projectionInput.currentIdentity, oldAttempt, sourcePosition: projectionInput.sourcePosition });
  const events = [];
  stale.runtime.events.on('result', data => events.push(data));
  const duplicate = await stale.runtime.recordResult({ ...oldResult, status: 'passed', checks: [{ checkId: 'check.email', result: 'passed', exitCode: 0 }] });
  check('contradictory duplicate result refused and not broadcast', !duplicate.ok && events.length === 0, { duplicate, events });
  let simulatedStatus = 'failed';
  const linked = await setup(
    async input => outcome({ ...input, digest: candidateDigest(input.job) }, simulatedStatus),
    input => projectDemoStatus({ ...input, profile,
      approvedGraph: { projectId: input.job.projectId, specRevision: 1, nodes: graph.nodes, edges: graph.edges },
      snapshots: input.snapshots.map(snapshot => snapshot.manifest),
      scopes: config.bindings.map(binding => ({ sessionId: binding.sessionId, taskIds: [binding.taskId], requirementIds: ['req.email'], contractIds: ['ctr.email'],
        plannedPaths: [binding.taskId === 'task.api' ? 'src/producer.ts' : 'src/consumer.ts'], expectedSpecRevision: 1, expectedIntentRevision: 1 })),
      result: { ...input.result, logs: `runner://${input.result.candidateDigest}/${input.attemptId}` },
    }),
  );
  await linked.runtime.runCurrent();
  const failed = (await linked.runtime.readStatus('session.ui')).status;
  const affected = failed.projection.findings.flatMap(finding => finding.affectedIds);
  check('real server and projection map failure to approved graph', failed.projection.state === 'current_failed' && affected.includes('ctr.email') && affected.includes('req.email'), { state: failed.projection.state, affected });
  simulatedStatus = 'passed';
  await linked.capture('session.api', 2);
  await linked.runtime.prepareCurrent();
  await linked.runtime.runCurrent();
  const passed = (await linked.runtime.readStatus('session.ui')).status;
  check('real server and projection preserve scoped pass and failure history', passed.projection.state === 'current_passed' &&
    JSON.stringify(passed.projection.coveredAcceptanceIds) === '["ac.email"]' && passed.projection.unverifiedAcceptanceIds.includes('ac.manual') &&
    passed.historical.some(record => record.attemptId === failed.attempt.attemptId && record.status === 'failed'),
    { state: passed.projection.state, covered: passed.projection.coveredAcceptanceIds, manual: passed.projection.unverifiedAcceptanceIds, historical: passed.historical });
  // Actual feed subprocess, SSE and authenticated HTTP over the real DB runtime.
  // Only the runner remains an injected test double; no native/container claim.
  const feedRoot = await mkdtemp(join(root, 'feed-test-'));
  const tokenFile = join(feedRoot, 'token');
  const app = buildDemoServer({ runtime: linked.runtime, tokenFile, token: issueDemoToken(tokenFile) });
  let child;
  let exited;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = app.server.address().port;
    const feedConfig = join(feedRoot, 'config.json');
    await writeFile(feedConfig, JSON.stringify({ host: '127.0.0.1', port, tokenFile, bindings: config.bindings }), { mode: 0o600 });
    child = spawn(process.execPath, [fileURLToPath(new URL('./feed.mjs', import.meta.url)), feedConfig], { stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(child, 'exit');
    let output = '', stderr = '';
    child.stdout.on('data', data => { output += data; if (output.length > 1_048_576) child.kill('SIGTERM'); });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
    async function until(predicate) {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Feed exited before its expected output: ' + stderr);
        if (Date.now() >= deadline) throw new Error('Feed output deadline exceeded: ' + stderr);
        await delay(20);
      }
    }
    await until(() => output.includes('CURRENT CHECK PASSED'));
    const passEnd = output.length;
    await linked.capture('session.api', 3);
    await until(() => output.slice(passEnd).includes('NOT CURRENT'));
    const staleText = output.slice(passEnd);
    check('actual terminal feed invalidates an earlier pass after a save',
      !staleText.includes('CURRENT CHECK PASSED') && staleText.includes('NOT CURRENT'),
      { staleDisplayed: staleText.includes('NOT CURRENT'), greenReplayed: staleText.includes('CURRENT CHECK PASSED') });
    simulatedStatus = 'failed';
    await linked.runtime.prepareCurrent();
    await linked.runtime.runCurrent();
    await until(() => output.slice(passEnd).includes('CURRENT CHECK FAILED'));
    check('actual terminal feed renders mapped failures from fresh status',
      output.includes('req.email') && output.includes('ctr.email') && output.includes('manual / unverified criteria: ac.manual'),
      { failedDisplayed: true, mappedIdsDisplayed: output.includes('req.email') && output.includes('ctr.email'), manualUnverified: output.includes('manual / unverified criteria: ac.manual') });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await exited;
      clearTimeout(killTimer);
    }
    app.server.closeAllConnections();
    await app.close();
  }
  console.log(JSON.stringify({ kind: 'orchestration-integration-with-injected-runner', checks, allPassed: checks.every(check => check.passed) }, null, 2));
  process.exitCode = checks.every(check => check.passed) ? 0 : 1;
} finally { await pool.end(); }
