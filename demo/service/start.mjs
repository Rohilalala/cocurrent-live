// Local pilot service. One operator, one prepared project, loopback only.
//
//   node demo/service/start.mjs --config <prepared-config.json>
//
// This is the deployment unit. It composes the existing runtime and the
// context/status/events surface, adds same-service health/readiness, enforces a
// single owner per project through PostgreSQL, resumes pending work on startup,
// and drains on SIGTERM. demo/launch.mjs is a reference and is not modified.
//
// It never executes user application code on the host and never invokes a model.
import { readFile, mkdir, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { graphContentHash, checkProfileDigest } from '../../packages/contracts/dist/index.js';
import { resolveDemoContext, validateProposal } from '../../packages/context/dist/index.js';
import { createPool } from '../../apps/server/dist/pool.js';
import { migrate, readMigrations, readAppliedMigrations, validateHistory } from '../../apps/server/dist/migrate.js';
import { createDemoRuntime } from '../../apps/server/dist/demo-runtime.js';
import { startDemoServer } from '../../apps/server/dist/demo-server.js';
import { acquireProjectOwnership } from '../../apps/server/dist/ownership.js';
import { ServiceScheduler, serviceReadiness } from '../../apps/server/dist/service.js';

const args = process.argv.slice(2);
const flag = args.indexOf('--config');
if (flag === -1 || args[flag + 1] === undefined || args.length !== 2) {
  console.error('Usage: node demo/service/start.mjs --config <prepared-config.json>');
  process.exit(2);
}
const configFile = resolve(args[flag + 1]);
const root = dirname(configFile);
const log = (event, detail) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));
const fail = (code, detail) => { console.error(JSON.stringify({ event: 'startup_refused', code, detail })); process.exit(1); };

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

// ---------------------------------------------------------------- bootstrap
const config = await readJson(configFile);
if (config.host !== '127.0.0.1') fail('HOST_NOT_LOOPBACK', 'only literal 127.0.0.1 is permitted');
const port = Number(config.port);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) fail('BAD_PORT', 'port must be 1..65535');

const graph = await readJson(config.graphFile);
const sourceManifest = await readJson(config.sourceManifestFile);
const profile = await readJson(config.profileFile);
const approval = await readJson(config.approvalFile);
const trustedInventory = await readJson(join(root, 'trusted-inventory.json'));

let bootstrapDetail = 'explicit lead approval matches the prepared graph and profile';
let bootstrapOk = true;
const reject = detail => { bootstrapOk = false; bootstrapDetail = detail; };

// Identity is validated BEFORE anything is claimed ready. A fixture may be
// SYNTHETIC, but it must say so; nothing here manufactures approval.
if (!approval.approvedBy || approval.authority !== 'explicit-project-lead-approval') reject('approval is not an explicit project-lead approval');
else if (approval.graphHash !== graphContentHash(graph) || approval.graphHash !== config.graphHash) reject('approved graph hash does not match the prepared graph');
else if (approval.checkProfileDigest !== checkProfileDigest(profile) || approval.checkProfileDigest !== config.checkProfileDigest) reject('approved check profile digest does not match the prepared profile');
else if (!Number.isSafeInteger(approval.specRevision)) reject('approval carries no usable specRevision');
else if (!validateProposal(graph, null, sourceManifest).approvable) reject('prepared graph is not approvable');
if (!bootstrapOk) fail('BOOTSTRAP_INVALID', bootstrapDetail);

if (!Array.isArray(config.bindings) || config.bindings.length !== 2 ||
    new Set(config.bindings.map(b => b.sessionId)).size !== 2 ||
    new Set(config.bindings.map(b => b.taskId)).size !== 2) {
  fail('BINDINGS_INVALID', 'exactly two distinct session/task bindings are required');
}

const approvedRef = { projectId: config.projectId, specRevision: approval.specRevision, graphHash: config.graphHash };
const approvedGraph = { projectId: graph.projectId, specRevision: approval.specRevision, nodes: graph.nodes, edges: graph.edges };
const scopes = config.bindings.map(binding => {
  const task = graph.nodes.find(n => n.id === binding.taskId && n.kind === 'task');
  if (!task) fail('BINDINGS_INVALID', `no approved task node for ${binding.taskId}`);
  return { sessionId: binding.sessionId, taskIds: [task.id], requirementIds: [], contractIds: [],
    plannedPaths: task.paths, expectedSpecRevision: approval.specRevision, expectedIntentRevision: binding.intentRevision };
});

// ------------------------------------------------------------- private inputs
const databaseFile = join(root, 'database-url');
const info = await lstat(databaseFile).catch(() => null);
if (!info || !info.isFile() || (info.mode & 0o077) !== 0) fail('DATABASE_CONFIG_NOT_PRIVATE', 'database-url must be a private regular file (0600)');
const databaseUrl = (await readFile(databaseFile, 'utf8')).trim();

// ------------------------------------------------------------ optional peers
// A missing capability is NAMED. Nothing is substituted and nothing is stubbed.
const capabilities = {};
const load = async (spec, name) => {
  if (!spec) { capabilities[name] = false; return undefined; }
  try {
    const mod = await import(spec.module.startsWith('.') ? resolve(root, spec.module) : spec.module);
    const fn = mod[spec.export ?? 'default'];
    capabilities[name] = typeof fn === 'function';
    return typeof fn === 'function' ? fn : undefined;
  } catch (error) {
    capabilities[name] = false;
    log('capability_unavailable', { name, reason: error?.code ?? error?.name ?? 'import failed' });
    return undefined;
  }
};
const caps = config.capabilities ?? {};
const runDemoCandidate = await load(caps.runDemoCandidate, 'runDemoCandidate');
const projectDemoStatus = await load(caps.projectDemoStatus, 'projectDemoStatus');
const startDemoCapture = await load(caps.startDemoCapture, 'startDemoCapture');

// ----------------------------------------------------------------- ownership
// Acquired BEFORE the listener binds, so a second instance refuses without ever
// touching the port or the token file.
const owned = await acquireProjectOwnership(databaseUrl, config.projectId);
if (!owned.ok) fail(owned.problems[0]?.code ?? 'OWNERSHIP_REFUSED', owned.problems.map(p => p.detail).join('; '));
const ownership = owned.ownership;
log('ownership_acquired', { projectId: config.projectId, pid: process.pid });

const pool = createPool(databaseUrl);
await migrate(pool);
await pool.query(
  `INSERT INTO projects (id,name,lead_member_id,active_spec_revision,epoch_id)
   VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
  [config.projectId, config.projectName ?? 'Cocurrent pilot', approval.approvedBy, approval.specRevision, config.epochId],
);

const blobRoot = join(root, 'capture');
await mkdir(blobRoot, { recursive: true });
await mkdir(config.privateRoot ?? join(root, 'private'), { recursive: true });

// ------------------------------------------------------------------ runtime
const watcherStarts = new Map();
let scheduler;
let runtime;

runtime = createDemoRuntime({
  pool,
  projectId: config.projectId,
  epochId: config.epochId,
  baseCommit: config.baseCommit,
  specRevision: approval.specRevision,
  intentRevision: config.bindings[0]?.intentRevision,
  bindings: config.bindings.map(b => ({ sessionId: b.sessionId, taskId: b.taskId })),
  scopes,
  approved: {
    graph, approvedRef, graphHash: config.graphHash, profile,
    checkProfileDigest: config.checkProfileDigest,
    runnerImageDigest: profile.runnerImageDigest,
    imageIdentityKind: 'registry-manifest', policyVersion: '0.2.0',
  },
  resolveDemoContext: input => resolveDemoContext(input),
  ...(runDemoCandidate ? {
    runDemoCandidate: input => runDemoCandidate({
      ...input,
      baselineRepository: config.baselineRepository,
      privateRoot: join(config.privateRoot ?? join(root, 'private'), input.attemptId),
      trustedRoot: config.trustedRoot,
      trustedInventory: trustedInventory.files,
      profile,
      imageRef: config.imageRef,
      // Ownership loss aborts bounded execution rather than leaving a zombie.
      signal: scheduler?.signal,
    }),
  } : {}),
  ...(projectDemoStatus ? {
    projectDemoStatus: input => projectDemoStatus({
      ...input, approvedGraph, profile, scopes,
      snapshots: Array.isArray(input.snapshots) ? input.snapshots.map(s => s.manifest) : [],
    }),
  } : {}),
  getContextEligibility: ({ sessionId, taskId }) => {
    const binding = config.bindings.find(b => b.sessionId === sessionId && b.taskId === taskId);
    if (!binding) return null;
    return {
      expectedSpecRevision: binding.specRevision ?? approval.specRevision,
      expectedIntentRevision: binding.intentRevision,
      currentIntentRevision: binding.intentRevision,
      satisfiedPrerequisiteTaskIds: [], ambiguousTaskIds: [],
      scopeEligibility: 'granted', scopeConflicts: [],
      // A missing runner is setup_required, not a lie about verification.
      verificationSetupComplete: capabilities.runDemoCandidate === true,
    };
  },
  // Capture starts ONLY through an eligible context activation.
  onContextReady: async ({ sessionId, taskId }) => {
    if (!startDemoCapture) return;
    if (watcherStarts.has(sessionId)) return;
    const binding = config.bindings.find(b => b.sessionId === sessionId && b.taskId === taskId);
    watcherStarts.set(sessionId, await startDemoCapture({
      binding, stateDir: join(blobRoot, sessionId),
      nextSequence: () => runtime.nextSequence(sessionId),
      onSnapshot: async input => {
        const admitted = await runtime.ingestSnapshot(input);
        if (!admitted.ok) throw new Error(admitted.problems.map(p => p.code).join(','));
        scheduler.request('new source admitted');
      },
      onError: error => log('capture_error', { sessionId, reason: error?.message ?? 'capture failed' }),
    }));
    log('capture_activated', { sessionId, taskId });
  },
});

scheduler = new ServiceScheduler({
  runtime, pool, projectId: config.projectId, ownership,
  onEvent: (event, payload) => log(`scheduler.${event}`, payload),
});

// ----------------------------------------------------------------- readiness
const migrationsOk = async () => {
  const client = await pool.connect();
  try {
    const applied = await readAppliedMigrations(client);
    const problems = validateHistory(readMigrations(), applied);
    if (problems.length > 0) return { ok: false, detail: problems.map(p => p.code).join(', ') };
    const available = readMigrations();
    return applied.length === available.length
      ? { ok: true, detail: `schema at ${available.at(-1)?.version}` }
      : { ok: false, detail: `${available.length - applied.length} migration(s) pending` };
  } catch (error) {
    return { ok: false, detail: `ledger unreadable: ${error?.code ?? 'unknown'}` };
  } finally { client.release(); }
};

const started = await startDemoServer({
  runtime,
  tokenFile: config.tokenFile ?? join(root, 'token'),
  port,
  probes: {
    readiness: () => serviceReadiness({
      pool, projectId: config.projectId, ownership, scheduler,
      bindings: config.bindings, capabilities,
      // The runner and capture are required to verify saved source. The
      // projection is a display aid; without it status is still served, with
      // projection null.
      requiredCapabilities: ['runDemoCandidate', 'startDemoCapture'],
      blobRootExists: () => existsSync(blobRoot),
      migrationsOk,
      bootstrapOk: { ok: bootstrapOk, detail: bootstrapDetail },
    }),
  },
});

// Never print the token; only where it lives.
log('listening', { url: started.url, tokenFile: started.tokenFile, capabilities });

// ------------------------------------------------- automatic startup resume
// Resume whatever is already pending, with no operator call.
scheduler.request('startup resume');

// ------------------------------------------------------------------ shutdown
let shuttingDown = false;
const shutdown = async signal => {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutdown_begin', { signal });
  try { await started.app.close(); } catch { /* already closing */ }
  for (const handle of watcherStarts.values()) {
    try { await handle?.stop?.(); } catch { /* best effort */ }
  }
  // Drain the scheduling chain, then release ownership so a replacement may start.
  await scheduler.shutdown({ abortInFlight: signal === 'SIGINT' });
  await pool.end().catch(() => undefined);
  log('shutdown_complete', { signal });
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Fail closed: if ownership is lost we stop serving rather than continue as a
// zombie that still answers requests and schedules work.
ownership.events.once('lost', lost => {
  log('ownership_lost', { reason: lost?.reason ?? 'unknown' });
  void (async () => {
    try { await started.app.close(); } catch { /* already closing */ }
    await pool.end().catch(() => undefined);
    process.exit(3);
  })();
});
