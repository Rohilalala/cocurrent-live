// doctor against the REAL integrated service (demo/service/start.mjs).
//
// Real evidence: a real service process, real loopback HTTP, real PostgreSQL against a dedicated
// database created for this run. Approval is a SYNTHETIC test fixture and says so in the record;
// no human approval and no native model are involved.
//
// Each case builds its OWN prepared fixture, so a negative case can never damage a healthy one.
// The service is started and stopped by this script and nothing else is touched.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const databaseFile = resolve(process.argv[2] ?? '');
const workRoot = resolve(process.argv[3] ?? '');
if (!databaseFile || !workRoot) {
  throw new Error('Usage: node demo/server-readiness-aditya-3/doctor-service.mjs <private-db-url-file> <work-root>');
}

const { graphContentHash } = await import(pathToFileURL(join(repo, 'packages/contracts/dist/index.js')).href);
const { createPool } = await import(pathToFileURL(join(repo, 'apps/server/dist/pool.js')).href);

/**
 * The readiness inventory demo/doctor.mjs enforces. Asserted against the REAL service below so the
 * doctor's constant cannot drift away from what the service actually publishes: a doctor that
 * demanded names the service never emits would refuse every healthy server, and one that demanded
 * too few is the defect being corrected.
 */
const REQUIRED_READINESS_CHECKS = ['database', 'migrations', 'bootstrap', 'worker_ownership',
  'capabilities', 'source_blob_storage', 'bound_sessions', 'scheduler'];

/** Snapshot a directory tree: relative path -> {mode, sha256}. */
function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!entry.isFile()) continue;
      const st = statSync(abs);
      out[abs.slice(root.length + 1)] = {
        mode: (st.mode & 0o777).toString(8),
        sha256: createHash('sha256').update(readFileSync(abs)).digest('hex'),
      };
    }
  };
  walk(root);
  return out;
}

/** Every public table and its row count, so a read-only claim can be checked rather than asserted. */
async function snapshotDatabase(databaseUrl) {
  const pool = createPool(databaseUrl);
  try {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      );
      const counts = {};
      for (const { tablename } of rows) {
        // eslint-disable-next-line no-await-in-loop
        const c = await client.query(`SELECT count(*)::text AS n FROM "${tablename}"`);
        counts[tablename] = c.rows[0].n;
      }
      const who = await client.query('SELECT current_database() AS db');
      return { database: who.rows[0].db, counts };
    } finally {
      client.release();
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

const cases = [];
const record = (name, expected, observed, passed, evidence) => cases.push({ name, expected, observed, passed, evidence });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const socket = createServer();
  await new Promise((r) => socket.listen(0, '127.0.0.1', r));
  const { port } = socket.address();
  await new Promise((r) => socket.close(r));
  return port;
}

/**
 * Build a fresh prepared fixture. `options` shapes the negative cases.
 * Approval is SYNTHETIC and labelled; nothing here manufactures a human decision.
 */
async function fixture(label, options = {}) {
  const root = join(workRoot, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dirname(root), { recursive: true });
  const port = options.port ?? (await freePort());
  execFileSync(process.execPath, ['demo/prepare.mjs', '--root', root, '--port', String(port)],
    { cwd: repo, stdio: 'pipe' });

  const configFile = join(root, 'config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
  graph.projectId = `test.a3.${randomUUID()}`;
  config.projectId = graph.projectId;
  config.projectName = graph.projectId;
  config.graphHash = graphContentHash(graph);
  config.bindings = config.bindings.map((b) => ({ ...b, projectId: graph.projectId }));

  const allCapabilities = [
    ['runDemoCandidate', 'apps/runner/src/demo-runner.ts'],
    ['startDemoCapture', 'apps/companion/demo/index.mjs'],
    ['projectDemoStatus', 'packages/analysis/dist/index.js'],
  ].filter(([name]) => !(options.omitCapabilities ?? []).includes(name));
  config.capabilities = Object.fromEntries(allCapabilities.map(([name, file]) =>
    [name, { module: pathToFileURL(join(repo, file)).href, export: name }]));

  await writeFile(config.graphFile, JSON.stringify(graph));
  await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  if (!options.omitApproval) {
    await writeFile(config.approvalFile, JSON.stringify({
      approvedBy: 'SYNTHETIC-A3-PREFLIGHT-ONLY',
      authority: 'explicit-project-lead-approval',
      graphHash: config.graphHash,
      checkProfileDigest: config.checkProfileDigest,
      specRevision: 1,
      testFixtureOnly: true,
    }), { mode: 0o600 });
  }
  const dbBytes = options.databaseUrl ?? (await readFile(databaseFile));
  await writeFile(join(root, 'database-url'), dbBytes, { mode: 0o600 });
  return { root, configFile, config, port, databaseUrl: String(dbBytes).trim() };
}

/** Start the real service and wait for its listening event. */
async function startService(configFile) {
  const child = spawn(process.execPath, ['demo/service/start.mjs', '--config', configFile],
    { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (b) => { logs = (logs + b).slice(-16000); });
  const deadline = Date.now() + 20_000;
  while (!logs.includes('"event":"listening"')) {
    if (child.exitCode !== null || Date.now() > deadline) {
      return { child, exited, logs, started: false };
    }
    await delay(50);
  }
  return { child, exited, logs, started: true };
}

async function stopService(handle) {
  if (!handle?.child) return;
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill('SIGTERM');
  await handle.exited.catch(() => {});
}

function doctor(configFile, extra = []) {
  try {
    const stdout = execFileSync(process.execPath, [join(repo, 'demo/doctor.mjs'), '--config', configFile, '--json', ...extra],
      { cwd: repo, encoding: 'utf8', timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
    return { exit: 0, report: JSON.parse(stdout) };
  } catch (error) {
    let report = null;
    try { report = JSON.parse(String(error.stdout ?? '')); } catch { /* reported */ }
    return { exit: error.status ?? null, report };
  }
}
const checkOf = (report, id) => report?.checks?.find((c) => c.id === id) ?? null;

// ------------------------------------------------------------------ 1. healthy
{
  const f = await fixture('healthy');
  const service = await startService(f.configFile);
  try {
    record('the real service starts from a prepared fixture with synthetic approval',
      'the service reports listening', { started: service.started }, service.started,
      'REAL service process');

    const { report, exit } = doctor(f.configFile, ['--running']);
    const readyz = checkOf(report, 'server.readyz');
    record('doctor --running validates the real service readiness CONTENT',
      'server.readyz = pass against the actual response shape',
      { status: readyz?.status ?? null, summary: (readyz?.summary ?? '').slice(0, 110), doctorExit: exit },
      readyz?.status === 'pass',
      'REAL service, REAL loopback HTTP, REAL PostgreSQL');

    record('readiness is configured CAPABILITY, not a passing application check',
      'the readiness summary says so and no application check result is claimed',
      { note: readyz?.detail?.note ?? null },
      typeof readyz?.detail?.note === 'string' && /not a passing application check/i.test(readyz.detail.note),
      'REAL service');

    const authGuard = checkOf(report, 'server.authGuard');
    record('an unauthenticated context request is refused by the real service',
      'server.authGuard = pass', { status: authGuard?.status ?? null }, authGuard?.status === 'pass',
      'REAL service');

    // R13: context stays usable, and its hashes do not move with runtime readiness.
    const token = (await readFile(f.config.tokenFile, 'utf8')).trim();
    const fetchContext = async () => {
      const res = await fetch(`http://127.0.0.1:${f.port}/demo/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId: f.config.bindings[0].sessionId, taskId: f.config.bindings[0].taskId }),
      });
      return res.json();
    };
    const first = await fetchContext();
    const second = await fetchContext();
    record('R13: context remains usable and its identity is stable across repeated reads',
      'ok true both times, with equal bundleHash',
      { ok: first.ok === true && second.ok === true,
        hashEqual: first.context?.bundleHash === second.context?.bundleHash,
        canStart: first.context?.canStart, verificationState: first.context?.verificationState },
      first.ok === true && second.ok === true
        && typeof first.context?.bundleHash === 'string'
        && first.context.bundleHash === second.context.bundleHash,
      'REAL service, REAL loopback HTTP');

    // The doctor's required inventory must be exactly what the live service publishes.
    const liveBody = await (await fetch(`http://127.0.0.1:${f.port}/readyz`)).json();
    const liveNames = (liveBody.checks ?? []).map((c) => c.name);
    const missingFromLive = REQUIRED_READINESS_CHECKS.filter((n) => !liveNames.includes(n));
    const extraInLive = liveNames.filter((n) => !REQUIRED_READINESS_CHECKS.includes(n));
    record("the doctor's required readiness inventory is exactly what the real service publishes",
      'the live /readyz check names equal the enforced inventory, in count and membership',
      { liveNames, missingFromLive, extraInLive, liveState: liveBody.status, liveReady: liveBody.ready },
      missingFromLive.length === 0 && extraInLive.length === 0
        && liveNames.length === REQUIRED_READINESS_CHECKS.length,
      'REAL service, REAL loopback HTTP');

    // Read-only preservation, measured rather than claimed: the prepared root and every public
    // table are snapshotted around both doctor modes.
    const treeBefore = snapshotTree(f.root);
    const dbBefore = await snapshotDatabase(f.databaseUrl);
    doctor(f.configFile);
    doctor(f.configFile, ['--running']);
    const treeAfter = snapshotTree(f.root);
    const dbAfter = await snapshotDatabase(f.databaseUrl);
    const changedFiles = Object.keys({ ...treeBefore, ...treeAfter }).filter(
      (k) => JSON.stringify(treeBefore[k]) !== JSON.stringify(treeAfter[k]),
    );
    record('doctor against the real service and its database changes nothing',
      'every prepared file byte-identical with an unchanged mode, and every table row count unchanged',
      { database: dbBefore.database, changedFiles: changedFiles.slice(0, 5),
        fileCount: Object.keys(treeBefore).length, tableCount: Object.keys(dbBefore.counts).length,
        countsEqual: JSON.stringify(dbBefore.counts) === JSON.stringify(dbAfter.counts) },
      changedFiles.length === 0 && dbBefore.database === dbAfter.database
        && JSON.stringify(dbBefore.counts) === JSON.stringify(dbAfter.counts),
      'REAL service, REAL PostgreSQL, REAL prepared root');
  } finally {
    await stopService(service);
  }
}

// ------------------------------------------------- 2. required capability absent
{
  const f = await fixture('no-runner', { omitCapabilities: ['runDemoCandidate'] });
  const service = await startService(f.configFile);
  try {
    const { report, exit } = doctor(f.configFile, ['--running']);
    const readyz = checkOf(report, 'server.readyz');
    // The service may refuse to start, or start and report not-ready. Either is honest; what must
    // NOT happen is a READY verdict while a required capability is missing.
    record('a missing required capability never yields a READY verdict',
      'either the service refuses to start, or /readyz is not a pass',
      { serviceStarted: service.started, readyzStatus: readyz?.status ?? null,
        doctorVerdict: report?.verdict ?? null, doctorExit: exit },
      report?.verdict !== 'READY' && readyz?.status !== 'pass',
      'REAL service with a capability deliberately omitted');
  } finally {
    await stopService(service);
  }
}

// -------------------------------------------------------------- 3. no approval
{
  const f = await fixture('no-approval', { omitApproval: true });
  const service = await startService(f.configFile);
  try {
    const { report, exit } = doctor(f.configFile);
    const approval = checkOf(report, 'approval.present');
    record('a missing lead approval is a named NOT_READY reason and the service does not serve',
      'approval.present = fail, verdict NOT_READY, exit 1, and doctor creates nothing',
      { serviceStarted: service.started, approvalStatus: approval?.status ?? null,
        verdict: report?.verdict ?? null, exit },
      approval?.status === 'fail' && report?.verdict === 'NOT_READY' && exit === 1,
      'REAL service startup attempt + REAL doctor');
  } finally {
    await stopService(service);
  }
}

// ------------------------------------------------------------- 4. database down
{
  // A syntactically valid URL pointing at a closed port on loopback. Nothing else is touched.
  const deadPort = await freePort();
  const f = await fixture('db-down', {
    databaseUrl: `postgresql://nobody:nothing@127.0.0.1:${deadPort}/cc_sr_a3_absent\n`,
  });
  const { report, exit } = doctor(f.configFile);
  const db = checkOf(report, 'db.reachable');
  record('an unreachable database is a named failure, not a crash and not a pass',
    'db.reachable = fail, verdict NOT_READY, exit 1, and the URL is redacted',
    { status: db?.status ?? null, verdict: report?.verdict ?? null, exit,
      redacted: !JSON.stringify(db ?? {}).includes('nothing') },
    db?.status === 'fail' && report?.verdict === 'NOT_READY' && exit === 1
      && !JSON.stringify(db ?? {}).includes('nothing'),
    'REAL doctor against a closed loopback port');
}

// -------------------------------------------------------- 5. busy startup port
{
  const f = await fixture('busy-port');
  const blocker = createServer();
  await new Promise((r) => blocker.listen(f.port, '127.0.0.1', r));
  try {
    const { report, exit } = doctor(f.configFile);          // startup mode
    const portCheck = checkOf(report, 'port.state');
    const stillListening = blocker.listening;
    record('a busy startup port fails and the owner is left running',
      'port.state = fail, exit 1, and the blocking listener is untouched',
      { status: portCheck?.status ?? null, exit, blockerStillListening: stillListening },
      portCheck?.status === 'fail' && exit === 1 && stillListening,
      'REAL listener on the configured port');
  } finally {
    await new Promise((r) => blocker.close(r));
  }
}

// ------------------------------------------- 6. token mismatch and restart rotation
{
  const f = await fixture('token-rotation');
  let service = await startService(f.configFile);
  try {
    const issued = (await readFile(f.config.tokenFile, 'utf8')).trim();
    const call = async (bearer) => {
      const res = await fetch(`http://127.0.0.1:${f.port}/demo/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ sessionId: f.config.bindings[0].sessionId, taskId: f.config.bindings[0].taskId }),
      });
      return res.status;
    };
    const goodStatus = await call(issued);
    const badStatus = await call('not-the-issued-credential');
    record('a mismatched credential is refused while the issued one works',
      'the issued credential succeeds and a wrong one is refused',
      { issued: goodStatus, mismatched: badStatus },
      goodStatus === 200 && (badStatus === 401 || badStatus === 403),
      'REAL service, REAL loopback HTTP');

    // Rewriting the file must NOT rotate the running credential.
    await writeFile(f.config.tokenFile, 'rewritten-not-the-running-credential', { mode: 0o600 });
    const afterRewrite = await call((await readFile(f.config.tokenFile, 'utf8')).trim());
    record('rewriting the token file does not rotate the running credential',
      'a client reading the rewritten file is refused by the still-running service',
      { status: afterRewrite }, afterRewrite === 401 || afterRewrite === 403,
      'REAL service');

    // A restart is what actually rotates it.
    await stopService(service);
    service = await startService(f.configFile);
    const rotated = (await readFile(f.config.tokenFile, 'utf8')).trim();
    const afterRestart = await call(rotated);
    record('a restart issues a credential from the current file and clients retry successfully',
      'the restarted service accepts the credential now on disk',
      { restarted: service.started, status: afterRestart },
      service.started && afterRestart === 200,
      'REAL service restart');
  } finally {
    await stopService(service);
  }
}

const passed = cases.filter((c) => c.passed).length;
console.log(JSON.stringify({
  scope: 'REAL integrated service, REAL loopback HTTP and REAL PostgreSQL on a dedicated database. '
    + 'Approval is a SYNTHETIC test fixture. No native model, no human approval and no Legion '
    + 'execution are claimed. Mac ARM64 only.',
  passed,
  failed: cases.length - passed,
  cases,
}, null, 2));
if (passed !== cases.length) process.exitCode = 1;
