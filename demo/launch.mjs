import { readFile, mkdir, lstat } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson, graphContentHash, checkProfileDigest, decideCanStart } from '../packages/contracts/dist/index.js';
import { resolveDemoContext, validateProposal } from '../packages/context/dist/index.js';
import { createPool } from '../apps/server/dist/pool.js';
import { migrate } from '../apps/server/dist/migrate.js';
import { createDemoRuntime } from '../apps/server/dist/demo-runtime.js';
import { startDemoServer } from '../apps/server/dist/demo-server.js';

if (process.argv.length !== 3) throw new Error('Usage: node demo/launch.mjs <prepared-config.json>');
const configFile = resolve(process.argv[2]);
const root = dirname(configFile);
const config = JSON.parse(await readFile(configFile, 'utf8'));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const graph = await readJson(config.graphFile);
const sourceManifest = await readJson(config.sourceManifestFile);
const profile = await readJson(config.profileFile);
const approval = await readJson(config.approvalFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
if (config.host !== '127.0.0.1') throw new Error('Only literal loopback is permitted.');
if (!approval.approvedBy || approval.authority !== 'explicit-project-lead-approval' ||
    approval.graphHash !== graphContentHash(graph) || approval.graphHash !== config.graphHash ||
    approval.checkProfileDigest !== checkProfileDigest(profile) || approval.checkProfileDigest !== config.checkProfileDigest ||
    approval.specRevision !== 1) throw new Error('Exact graph/profile lead approval is required.');
if (hash(await readFile(join(root, 'spec/account-demo.md'))) !== sourceManifest.entries[0].sha256 ||
    !validateProposal(graph, null, sourceManifest).approvable) throw new Error('Prepared source or graph is invalid.');
if (config.checkProfileDigest !== 'b46b196a0ef9d922727b9ae1c7979e0d48b395a7f7af009a529e34f61395ce89') throw new Error('Unsupported fixed demo profile.');
const inventory = await readJson(join(root, 'trusted-inventory.json'));
if (hash(canonicalJson(inventory)) !== profile.fixtureDigest) throw new Error('Trusted inventory mismatch.');
for (const file of inventory.files) {
  if (hash(await readFile(join(config.trustedRoot, file.path))) !== file.sha256) throw new Error('Trusted source changed after preparation.');
}
const approvedRef = { projectId: config.projectId, specRevision: approval.specRevision, graphHash: config.graphHash };
const approvedGraph = { projectId: graph.projectId, specRevision: approval.specRevision, nodes: graph.nodes, edges: graph.edges };
if (config.bindings.length !== 2 || new Set(config.bindings.map(binding => binding.sessionId)).size !== 2 ||
    new Set(config.bindings.map(binding => binding.taskId)).size !== 2) throw new Error('Exactly two distinct demo task/session bindings are required.');
const scopes = config.bindings.map(binding => {
  const task = graph.nodes.find(node => node.id === binding.taskId && node.kind === 'task');
  if (!task || !['task.api', 'task.ui'].includes(task.id)) throw new Error('Invalid task binding.');
  return { sessionId: binding.sessionId, taskIds: [task.id], requirementIds: ['req.email'], contractIds: ['ctr.email'], plannedPaths: task.paths,
    expectedSpecRevision: 1, expectedIntentRevision: binding.intentRevision };
});
if (scopes[0].plannedPaths.some(path => scopes[1].plannedPaths.includes(path))) throw new Error('Demo task paths overlap.');

// Deliberate fixed integration imports. A missing export stops startup;
// no replacement watcher, runner or projection is invented in this launcher.
const { startDemoCapture } = await import('../apps/companion/demo/index.mjs');
const { runDemoCandidate } = await import('../apps/runner/src/demo-runner.ts');
const { projectDemoStatus } = await import('../packages/analysis/dist/index.js');
if ([startDemoCapture, runDemoCandidate, projectDemoStatus].some(fn => typeof fn !== 'function')) throw new Error('A required demo capability is not exported.');
const databaseFile = join(root, 'database-url');
const info = await lstat(databaseFile);
if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Database configuration must be a private regular file.');
const pool = createPool((await readFile(databaseFile, 'utf8')).trim());
await migrate(pool);
await pool.query(`INSERT INTO projects (id,name,lead_member_id,active_spec_revision,epoch_id)
  VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
  [config.projectId, 'Trusted Cocurrent email demo', approval.approvedBy, approval.specRevision, config.epochId]);
const project = await pool.query('SELECT lead_member_id,active_spec_revision,epoch_id FROM projects WHERE id=$1', [config.projectId]);
if (project.rows[0]?.lead_member_id !== approval.approvedBy || project.rows[0]?.active_spec_revision !== approval.specRevision || project.rows[0]?.epoch_id !== config.epochId) throw new Error('Existing project does not match explicit bootstrap.');
const incompatibleHistory = await pool.query('SELECT 1 FROM session_snapshots WHERE project_id=$1 AND (base_commit<>$2 OR epoch_id<>$3 OR spec_revision<>$4) LIMIT 1', [config.projectId, config.baseCommit, config.epochId, approval.specRevision]);
if (incompatibleHistory.rowCount) throw new Error('Database contains another demo baseline; preserve it and select a fresh database.');
await mkdir(config.privateRoot, { recursive: true });
const abort = new AbortController();
const watcherStarts = new Map();
const captureErrors = new Map();
let runtime;
let requested = false;
let pump = null;
let admissions = Promise.resolve();
function requestVerification() {
  requested = true;
  if (pump) return;
  pump = (async () => {
    while (requested && !abort.signal.aborted) {
      requested = false;
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) {
        runtime.events.emit('snapshot', { state: 'awaiting_participants', problems: prepared.problems });
        continue;
      }
      const executed = await runtime.runCurrent();
      if (!executed.ok) runtime.events.emit('result', { state: 'setup_required', problems: executed.problems });
    }
  })().catch(error => {
    runtime.events.emit('result', { state: 'setup_required', message: error instanceof Error ? error.message : 'Execution unavailable' });
  }).finally(() => {
    pump = null;
    if (requested && !abort.signal.aborted) requestVerification();
  });
}
function activate(binding) {
  if (!watcherStarts.has(binding.sessionId)) {
    watcherStarts.set(binding.sessionId, startDemoCapture({
      binding, stateDir: join(root, 'capture', binding.sessionId),
      nextSequence: () => runtime.nextSequence(binding.sessionId),
      onSnapshot: input => {
        const admission = admissions.then(async () => {
          const result = await runtime.ingestSnapshot(input);
          if (!result.ok) throw new Error(JSON.stringify(result.problems));
          captureErrors.delete(binding.sessionId);
          requestVerification();
        });
        admissions = admission.catch(() => undefined);
        return admission;
      },
      onError: error => {
        captureErrors.set(binding.sessionId, 'Saved source capture unavailable');
        runtime.events.emit('snapshot', { sessionId: binding.sessionId, state: 'capture_unavailable', message: error instanceof Error ? error.message : 'Capture failed' });
      },
    }));
  }
  return watcherStarts.get(binding.sessionId);
}
runtime = createDemoRuntime({
  pool, projectId: config.projectId, epochId: config.epochId, baseCommit: config.baseCommit,
  specRevision: approval.specRevision, intentRevision: 1, bindings: config.bindings, scopes,
  approved: { graph, approvedRef, profile, checkProfileDigest: config.checkProfileDigest, runnerImageDigest: profile.runnerImageDigest, imageIdentityKind: 'registry-manifest', policyVersion: '0.2.0' },
  runDemoCandidate: input => runDemoCandidate({ ...input, baselineRepository: config.baselineRepository, privateRoot: config.privateRoot, trustedRoot: config.trustedRoot, profile, imageRef: config.imageRef, signal: abort.signal }),
  projectDemoStatus: input => {
    if (!Array.isArray(input.snapshots)) throw new Error('Dispatched snapshots are required for projection.');
    return projectDemoStatus({
      ...input, approvedGraph, profile, scopes,
      snapshots: input.snapshots.map(snapshot => snapshot.manifest),
      // The raw runner stdout/stderr stay in the persisted server result. This
      // opaque locator names that attempt record; it is not log text or proof.
      result: { ...input.result, logs: `runner://${input.result.candidateDigest}/${input.attemptId}` },
    });
  },
  resolveDemoContext: async input => {
    const binding = config.bindings.find(binding => binding.taskId === input.taskId);
    if (!binding) throw new Error('Task not bound.');
    const resolution = resolveDemoContext(input);
    if (!resolution.ok) throw new Error(JSON.stringify({ code: resolution.code, reasons: resolution.reasons }));
    const decision = decideCanStart({ bundle: resolution.bundle, approved: approvedRef,
      expectedSpecRevision: binding.specRevision, expectedIntentRevision: binding.intentRevision, currentIntentRevision: binding.intentRevision,
      satisfiedPrerequisiteTaskIds: [], ambiguousTaskIds: [], scopeEligibility: 'granted', scopeConflicts: [], verificationSetupComplete: true });
    if (decision.canStart) await activate(binding);
    return { ...resolution.bundle, ...decision, projectId: config.projectId, sessionId: binding.sessionId, taskId: binding.taskId };
  },
});
// Capture loss invalidates verification visibility even before another manifest
// can be admitted. Source remains unknown until a successful fresh capture.
const readStatus = runtime.readStatus.bind(runtime);
runtime.readStatus = async sessionId => {
  const response = await readStatus(sessionId);
  if (!response.ok || captureErrors.size === 0) return response;
  return { ...response, status: { ...response.status, state: 'capture_unavailable', stale: true, captureErrors: [...captureErrors.keys()] } };
};
const server = await startDemoServer({ runtime, tokenFile: config.tokenFile, host: '127.0.0.1', port: config.port });
console.log(JSON.stringify({ state: 'ready_for_context_commands', baseUrl: server.url, graphHash: config.graphHash, profileHash: config.checkProfileDigest,
  bindings: config.bindings.map(({ sessionId, taskId, worktree }) => ({ sessionId, taskId, worktree })), configFile,
  note: 'Capture starts only after the bound context command succeeds; no model runs automatically.' }));
async function stop() {
  if (abort.signal.aborted) return;
  abort.abort();
  await Promise.allSettled([...watcherStarts.values()].map(async started => (await started).stop()));
  await admissions;
  await pump;
  server.app.server.closeAllConnections();
  await server.app.close();
  await pool.end();
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
