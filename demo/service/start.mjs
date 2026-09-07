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
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson, graphContentHash, checkProfileDigest } from '../../packages/contracts/dist/index.js';
import { resolveDemoContext, validateProposal } from '../../packages/context/dist/index.js';
import { createPool } from '../../apps/server/dist/pool.js';
import { migrate, readMigrations, readAppliedMigrations, validateHistory } from '../../apps/server/dist/migrate.js';
import { createDemoRuntime } from '../../apps/server/dist/demo-runtime.js';
import { startDemoServer } from '../../apps/server/dist/demo-server.js';
import { acquireProjectOwnership } from '../../apps/server/dist/ownership.js';
import { ServiceScheduler, serviceReadiness, storageProbe } from '../../apps/server/dist/service.js';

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
const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------- bootstrap
const config = await readJson(configFile);
if (config.host !== '127.0.0.1') fail('HOST_NOT_LOOPBACK', 'only literal 127.0.0.1 is permitted');
const port = Number(config.port);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) fail('BAD_PORT', 'port must be 1..65535');

// STRUCTURE FIRST. Everything below iterates bindings and reads nested
// properties; `bindings: null` used to throw a TypeError before its own named
// validation could refuse it, so the operator got a stack trace instead of a
// diagnosis.
const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
if (!Array.isArray(config.bindings) || config.bindings.length !== 2) {
  fail('BINDINGS_INVALID', 'exactly two session/task bindings are required');
}
for (const binding of config.bindings) {
  if (!isObject(binding) || typeof binding.sessionId !== 'string' || typeof binding.taskId !== 'string') {
    fail('BINDINGS_INVALID', 'every binding must name a string sessionId and taskId');
  }
}
if (new Set(config.bindings.map(b => b.sessionId)).size !== 2 ||
    new Set(config.bindings.map(b => b.taskId)).size !== 2) {
  fail('BINDINGS_INVALID', 'the two bindings must be distinct in both session and task');
}

const graph = await readJson(config.graphFile);
const sourceManifest = await readJson(config.sourceManifestFile);
const profile = await readJson(config.profileFile);
const approval = await readJson(config.approvalFile);
const trustedInventory = await readJson(join(root, 'trusted-inventory.json'));

if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
  fail('GRAPH_INVALID', 'the approved graph must carry node and edge arrays');
}
if (!isObject(sourceManifest) || !Array.isArray(sourceManifest.entries)) {
  fail('SOURCE_MANIFEST_INVALID', 'the source manifest must carry an entries array');
}
if (!isObject(profile) || !isObject(profile.limits)) {
  fail('PROFILE_INVALID', 'the check profile must carry a limits object');
}
if (!isObject(approval)) fail('APPROVAL_INVALID', 'the approval must be an object');
if (!isObject(trustedInventory) || !Array.isArray(trustedInventory.files)) {
  fail('TRUSTED_INVENTORY_INVALID', 'the trusted inventory must carry a files array');
}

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

// The graph shape and hash alone do not establish that the prepared inputs are
// the ones this service will actually run. Each of these is a FACT the launcher
// can check cheaply and must not assume. No candidate code is executed here.
if (bootstrapOk) {
  const problems = [];

  // Binding / project / epoch / revision coherence.
  for (const binding of config.bindings) {
    if (binding.projectId !== undefined && binding.projectId !== config.projectId) problems.push(`binding ${binding.sessionId} names project ${binding.projectId}`);
    if (binding.epochId !== undefined && binding.epochId !== config.epochId) problems.push(`binding ${binding.sessionId} names epoch ${binding.epochId}`);
    if (binding.baseCommit !== undefined && binding.baseCommit !== config.baseCommit) problems.push(`binding ${binding.sessionId} names a different baseline`);
    if (binding.specRevision !== undefined && binding.specRevision !== approval.specRevision) problems.push(`binding ${binding.sessionId} expects spec revision ${binding.specRevision}, approved is ${approval.specRevision}`);
    if (!Number.isSafeInteger(binding.intentRevision) || binding.intentRevision < 0) problems.push(`binding ${binding.sessionId} has no usable intentRevision`);
  }
  if (graph.projectId !== undefined && graph.projectId !== config.projectId) problems.push('approved graph is for a different project');

  // Exact baseline commit: 40 hex, and resolvable in the baseline repository
  // when one is configured. `git rev-parse` reads refs; it runs no project code.
  if (!/^[0-9a-f]{40}$/.test(String(config.baseCommit ?? ''))) problems.push('baseCommit is not a full 40-character commit id');
  else if (config.baselineRepository) {
    try {
      const { execFileSync } = await import('node:child_process');
      const resolved = execFileSync('git', ['-C', config.baselineRepository, 'rev-parse', '--verify', `${config.baseCommit}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (resolved !== config.baseCommit) problems.push('baseline repository does not resolve the pinned commit');
    } catch { problems.push('pinned baseline commit is not present in the baseline repository'); }
  }

  // Source-manifest bytes: every declared entry must hash to its recorded value.
  for (const entry of sourceManifest.entries ?? []) {
    try {
      const bytes = await readFile(join(root, 'spec', entry.path.split('/').pop()));
      if (hashBytes(bytes) !== entry.sha256) problems.push(`source ${entry.path} does not match its recorded sha256`);
    } catch { problems.push(`source ${entry.path} declared by the manifest is missing`); }
  }

  // Trusted inventory and fixture digest.
  if (!Array.isArray(trustedInventory?.files) || trustedInventory.files.length === 0) problems.push('trusted inventory is absent or empty');
  else {
    if (hashBytes(Buffer.from(canonicalJson(trustedInventory), 'utf8')) !== profile.fixtureDigest) problems.push('trusted inventory does not hash to the profile fixtureDigest');
    for (const file of trustedInventory.files) {
      try {
        const bytes = await readFile(join(config.trustedRoot, file.path));
        if (hashBytes(bytes) !== file.sha256) problems.push(`trusted file ${file.path} changed after preparation`);
      } catch { problems.push(`trusted file ${file.path} is missing`); }
    }
  }

  // Pinned image identity and platform, enforced with the CONFIGURED RUNNER'S
  // OWN policy rather than a private copy of it. A launcher that invents its own
  // weaker rules accepts inputs the runner will later refuse.
  const pinned = String(profile.runnerImageDigest ?? '');
  const approvedPlatform = String(profile.limits?.platform ?? '');
  if (!/^sha256:[0-9a-f]{64}$/.test(pinned)) problems.push('profile carries no resolved runner image digest');

  // EXACT grammar, the runner's: <name>@<digest>, exactly one '@'. Reading
  // split('@')[1] accepted `node@<pinned digest>@unexpected`, because the extra
  // segment simply moved to index 2 and was never looked at.
  const refParts = String(config.imageRef ?? '').split('@');
  if (refParts.length !== 2 || refParts[1] !== pinned) {
    problems.push(`imageRef must be exactly <name>@${pinned || '<pinned digest>'}`);
  }

  // The approved platform is the profile's. A config that names a different one
  // is a disagreement about what was approved, not a preference.
  if (config.platform !== undefined && config.platform !== approvedPlatform) {
    problems.push(`config platform ${config.platform} disagrees with the approved profile platform ${approvedPlatform}`);
  }

  const runnerSpec = config.capabilities?.runDemoCandidate;
  if (runnerSpec) {
    // The runner needs a baseline to resolve; requiring it only when it happens
    // to be configured meant a missing one silently skipped baseline checking.
    if (!config.baselineRepository) {
      problems.push('the configured runner requires baselineRepository to resolve the pinned baseline commit');
    }
    let runner = null;
    try {
      runner = await import(runnerSpec.module.startsWith('.') ? resolve(root, runnerSpec.module) : runnerSpec.module);
    } catch {
      problems.push('the configured runner module could not be loaded, so its platform policy cannot be enforced');
    }
    if (runner?.DEMO_NODE_IMAGES) {
      if (!Object.hasOwn(runner.DEMO_NODE_IMAGES, approvedPlatform)) {
        problems.push(`approved platform ${approvedPlatform || '(absent)'} is not supported by the configured runner`);
      } else if (runner.DEMO_NODE_IMAGES[approvedPlatform] !== pinned) {
        problems.push(`approved digest is not the runner's image for ${approvedPlatform}`);
      }
    }
    if (typeof runner?.demoRuntimeViolation === 'function') {
      // Actual daemon and image metadata. process.arch describes THIS Node
      // process, not the Docker daemon that will run the candidate.
      const { execFileSync } = await import('node:child_process');
      const dockerOut = argv => {
        try { return execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
        catch { return null; }
      };
      const daemon = dockerOut(['info', '--format', '{{.OSType}}/{{.Architecture}}']);
      const image = dockerOut(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', String(config.imageRef ?? '')]);
      if (daemon === null || image === null) {
        problems.push('Docker daemon or pinned image metadata is unavailable, so the approved platform cannot be verified');
      } else {
        const violation = runner.demoRuntimeViolation(approvedPlatform, daemon, image);
        if (violation) problems.push(violation);
      }
    }
  }

  if (problems.length > 0) reject(problems.join('; '));
}
if (!bootstrapOk) fail('BOOTSTRAP_INVALID', bootstrapDetail);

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

// Fail closed from the MOMENT ownership exists, not once startup has finished.
// Registering this listener late dropped any loss that happened DURING startup:
// the emitter had no listener, nothing exited, and the process went on serving
// and scheduling without owning the project.
let httpApp = null;
const failClosed = reason => {
  log('ownership_lost', { reason });
  void (async () => {
    // Stop serving, then exit. Deliberately NOT pool.end(): a loss during
    // startup leaves other startup queries in flight, and ending the pool under
    // them throws "Cannot use a pool after calling end", which crashes the
    // process with exit 1 instead of the fail-closed exit 3. Exiting closes the
    // sockets anyway, and the advisory lock is already gone.
    try { await httpApp?.close(); } catch { /* already closing */ }
    process.exit(3);
  })();
};
ownership.events.once('lost', lost => failClosed(lost?.reason ?? 'unknown'));

const pool = createPool(databaseUrl);
await migrate(pool);
await pool.query(
  `INSERT INTO projects (id,name,lead_member_id,active_spec_revision,epoch_id)
   VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
  [config.projectId, config.projectName ?? 'Cocurrent pilot', approval.approvedBy, approval.specRevision, config.epochId],
);
// ON CONFLICT DO NOTHING silently accepts a row that disagrees with this
// bootstrap. Read it back and REFUSE a mismatched identity rather than serving
// one project's approval against another project's stored state.
{
  const existing = await pool.query('SELECT lead_member_id, active_spec_revision, epoch_id FROM projects WHERE id = $1', [config.projectId]);
  const row = existing.rows[0];
  if (!row) fail('PROJECT_IDENTITY_UNVERIFIED', `project ${config.projectId} could not be read back after bootstrap`);
  const mismatches = [];
  if (row.lead_member_id !== approval.approvedBy) mismatches.push(`stored lead ${row.lead_member_id} is not the approving lead`);
  if (row.active_spec_revision !== approval.specRevision) mismatches.push(`stored active revision ${row.active_spec_revision} is not the approved ${approval.specRevision}`);
  if (row.epoch_id !== null && row.epoch_id !== config.epochId) mismatches.push(`stored epoch ${row.epoch_id} is not ${config.epochId}`);
  if (mismatches.length > 0) fail('PROJECT_IDENTITY_MISMATCH', `${mismatches.join('; ')}; preserve that data and select a fresh database`);

  // Prior source under a different baseline/epoch/revision is not this project.
  const incompatible = await pool.query(
    'SELECT 1 FROM session_snapshots WHERE project_id=$1 AND (base_commit<>$2 OR epoch_id<>$3 OR spec_revision<>$4) LIMIT 1',
    [config.projectId, config.baseCommit, config.epochId, approval.specRevision],
  );
  if (incompatible.rowCount) fail('INCOMPATIBLE_HISTORY', 'the database holds source captured under a different baseline/epoch/revision; preserve it and select a fresh database');
}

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
      // Per-attempt scope, read at call time: a newer save cancels THIS job only.
      signal: scheduler?.currentJobSignal(),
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
  // Capture starts ONLY through an eligible context activation, or through a
  // restart that resumes an already-activated session (see activateCapture).
  onContextReady: async ({ sessionId, taskId }) => {
    const binding = config.bindings.find(b => b.sessionId === sessionId && b.taskId === taskId);
    if (!binding) return;
    await activateCapture(binding, 'context activation');
  },
});

scheduler = new ServiceScheduler({
  runtime, pool, projectId: config.projectId, ownership,
  onEvent: (event, payload) => log(`scheduler.${event}`, payload),
});

/**
 * Start watching one bound session's worktree for saves.
 *
 * Idempotent per session: the map entry is claimed BEFORE the await so two
 * concurrent activations cannot start two watchers for one session.
 */
const activateCapture = async (binding, reason) => {
  if (!startDemoCapture) return false;
  const { sessionId } = binding;
  if (watcherStarts.has(sessionId)) return false;
  watcherStarts.set(sessionId, null);
  try {
    watcherStarts.set(sessionId, await startDemoCapture({
      binding, stateDir: join(blobRoot, sessionId),
      nextSequence: () => runtime.nextSequence(sessionId),
      onSnapshot: async input => {
        const admitted = await runtime.ingestSnapshot(input);
        if (!admitted.ok) throw new Error(admitted.problems.map(p => p.code).join(','));
        // Newer valid source is persisted: cancel the superseded in-flight
        // attempt only, then schedule the newer candidate.
        // Only a genuinely newer sequence cancels the in-flight attempt.
        scheduler.supersede(sessionId, admitted.sequence);
        scheduler.request('new source admitted');
      },
      onError: error => log('capture_error', { sessionId, reason: error?.message ?? 'capture failed' }),
    }));
  } catch (error) {
    // Leave no claimed-but-dead entry behind, or the session can never be
    // watched again for the life of this process.
    watcherStarts.delete(sessionId);
    log('capture_start_failed', { sessionId, reason: error?.message ?? 'unknown' });
    return false;
  }
  log('capture_activated', { sessionId, taskId: binding.taskId, reason });
  return true;
};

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
      storageOk: () => storageProbe(blobRoot),
      migrationsOk,
      bootstrapOk: { ok: bootstrapOk, detail: bootstrapDetail },
    }),
  },
});

httpApp = started.app;

// Never print the token; only where it lives.
log('listening', { url: started.url, tokenFile: started.tokenFile, capabilities });

// ------------------------------------------------- automatic startup resume
// Resuming pending work is not enough: a restarted service that does not also
// resume WATCHING silently stops noticing saves until a client happens to ask
// for context again. A session with at least one admitted snapshot has already
// been activated, so resuming it manufactures no approval that did not exist.
for (const binding of config.bindings) {
  if (!ownership.held()) break; // losing ownership mid-startup: do no more work
  if ((await runtime.nextSequence(binding.sessionId)) > 1) {
    await activateCapture(binding, 'restart resume');
  }
}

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

// Ownership may have been lost while startup was still running. held() is the
// authority, not the timing of an event nobody was listening for yet.
if (!ownership.held()) failClosed('ownership lost during startup');
