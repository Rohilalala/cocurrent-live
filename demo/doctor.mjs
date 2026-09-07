// Read-only preflight for a prepared demo runtime.
//
// STRICTLY READ ONLY. It never creates approval, installs a package, migrates or otherwise mutates
// a database, changes a file mode, repairs a config, stops a listener or pulls an image. Every
// check either observes or reports that it could not observe. A check it cannot perform is
// reported as UNKNOWN, never as a pass.
//
// Two modes:
//   default    - "could a server start from this config?" The configured port must be FREE.
//   --running  - "is the server that is already up actually usable?" The port must be IN USE, and
//                authenticated capability is probed over real loopback HTTP.
//
// A preflight is not a reservation. Between this probe and a launcher's bind another process can
// take the port; the launcher must still handle EADDRINUSE and must never terminate the owner.
//
// Nothing here proves whole-server readiness or multi-machine access. It proves that this machine
// and this prepared root are, or are not, in a state where a start is worth attempting.
import { readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';

const run = promisify(execFile);

const SUPPORTED_NODE = '24.20.0';
const SUPPORTED_PNPM = '10.11.0';
const HOST = '127.0.0.1';

// ---------------------------------------------------------------- arguments
const argv = process.argv.slice(2);
let configPath;
let running = false;
let asJson = false;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--config') { configPath = argv[i + 1]; i += 1; continue; }
  if (argv[i] === '--running') { running = true; continue; }
  if (argv[i] === '--json') { asJson = true; continue; }
  fail(`unexpected argument: ${argv[i]}`);
}
if (!configPath) fail('Usage: node demo/doctor.mjs --config <prepared-config.json> [--running] [--json]');

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

// ------------------------------------------------------------------ results
const checks = [];
/** @param {'pass'|'fail'|'unknown'} status */
const add = (id, status, summary, detail = {}) => checks.push({ id, status, summary, detail });

/** Credentials and connection strings are never printed, only described. */
const redactUrl = (url) => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.username ? '<user>:<redacted>@' : ''}${u.hostname}:${u.port}${u.pathname}`;
  } catch {
    return '<unparseable database url, redacted>';
  }
};

// ------------------------------------------------------------ config identity
let config;
const configFile = resolve(configPath);
const root = dirname(configFile);
try {
  config = JSON.parse(await readFile(configFile, 'utf8'));
  add('config.readable', 'pass', `prepared config parsed`, { configFile, root });
} catch (error) {
  add('config.readable', 'fail', `cannot read or parse the prepared config: ${error.code ?? error.name}`, { configFile });
  await emit();
}

for (const field of ['projectId', 'epochId', 'baseCommit', 'bindings', 'graphFile', 'profileFile', 'tokenFile', 'host', 'port']) {
  if (config[field] === undefined) add('config.shape', 'fail', `config is missing required field: ${field}`);
}
if (!checks.some((c) => c.id === 'config.shape')) {
  add('config.shape', 'pass', `config carries every required field`, {
    bindings: (config.bindings ?? []).map((b) => `${b.sessionId}/${b.taskId}`),
  });
}
if (config.host !== HOST) {
  add('config.loopback', 'fail', `host must be the literal loopback ${HOST}; found ${String(config.host)}`);
} else {
  add('config.loopback', 'pass', `host is the literal loopback ${HOST}`);
}

// ------------------------------------------------------------------ toolchain
const nodeVersion = process.versions.node;
add('tool.node', nodeVersion === SUPPORTED_NODE ? 'pass' : 'fail',
  `node ${nodeVersion} (supported: ${SUPPORTED_NODE})`, { observed: nodeVersion, supported: SUPPORTED_NODE });

try {
  const { stdout } = await run('pnpm', ['--version'], { timeout: 15_000 });
  const pnpmVersion = stdout.trim();
  add('tool.pnpm', pnpmVersion === SUPPORTED_PNPM ? 'pass' : 'fail',
    `pnpm ${pnpmVersion} (supported: ${SUPPORTED_PNPM})`, { observed: pnpmVersion, supported: SUPPORTED_PNPM });
} catch {
  add('tool.pnpm', 'fail', 'pnpm is not runnable on PATH');
}

// ---------------------------------------------------------------- docker/image
let profile;
try {
  profile = JSON.parse(await readFile(config.profileFile, 'utf8'));
} catch {
  add('profile.readable', 'fail', 'check profile is unreadable', { profileFile: config.profileFile });
}
try {
  const { stdout } = await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 20_000 });
  add('docker.available', 'pass', `docker engine ${stdout.trim()} responded`);

  if (profile?.runnerImageDigest) {
    const ref = `node@${profile.runnerImageDigest}`;
    try {
      // Inspect only. Never pulls: an absent image is a reportable state, not something to fix.
      const { stdout: inspected } = await run(
        'docker', ['image', 'inspect', ref, '--format', '{{.Os}}/{{.Architecture}} {{index .RepoDigests 0}}'],
        { timeout: 30_000 },
      );
      const [platform, resolvedDigest] = inspected.trim().split(' ');
      const hostArch = process.arch === 'arm64' ? 'arm64' : process.arch;
      add('docker.image', 'pass', `pinned runner image present locally: ${platform}`, {
        requested: ref, resolvedDigest, platform, hostArch,
        platformMatchesHost: platform?.endsWith(hostArch) ?? false,
      });
      if (!(platform?.endsWith(hostArch) ?? false)) {
        add('docker.image.platform', 'fail',
          `resolved image platform ${platform} does not match host arch ${hostArch}; checks would run emulated or fail`);
      }
    } catch {
      add('docker.image', 'fail',
        `pinned runner image is NOT present locally; a check would fail at run time`,
        { requested: `node@${profile.runnerImageDigest}`, remedy: 'pull it deliberately before starting; doctor will not pull' });
    }
  }
} catch {
  add('docker.available', 'fail', 'docker is not runnable; no check can execute');
}

// ------------------------------------------------ approved graph/profile identity
try {
  const { graphContentHash, checkProfileDigest } = await import('../packages/contracts/dist/index.js');
  const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
  const graphHash = graphContentHash(graph);
  const profileHash = checkProfileDigest(profile);
  const graphOk = graphHash === config.graphHash;
  const profileOk = profileHash === config.checkProfileDigest;
  add('identity.graph', graphOk ? 'pass' : 'fail',
    graphOk ? 'graph content hash matches the prepared config' : 'graph content hash does NOT match the prepared config',
    { recomputed: graphHash, recorded: config.graphHash });
  add('identity.profile', profileOk ? 'pass' : 'fail',
    profileOk ? 'check profile digest matches the prepared config' : 'check profile digest does NOT match the prepared config',
    { recomputed: profileHash, recorded: config.checkProfileDigest });
} catch (error) {
  add('identity.graph', 'unknown', `could not recompute identity (build the workspace first): ${error.code ?? error.name}`);
}

// ----------------------------------------------------------------- approval
try {
  const approval = JSON.parse(await readFile(config.approvalFile, 'utf8'));
  const complete = approval.authority === 'explicit-project-lead-approval'
    && typeof approval.approvedBy === 'string' && approval.approvedBy !== ''
    && approval.graphHash === config.graphHash
    && approval.checkProfileDigest === config.checkProfileDigest
    && approval.specRevision === 1;
  add('approval.present', complete ? 'pass' : 'fail',
    complete
      ? `lead approval record is present and matches the prepared digests (approvedBy recorded)`
      : `approval record exists but does not match the required shape or digests`,
    { approvalFile: config.approvalFile });
} catch {
  // NOT_READY, named. A doctor must never write this record.
  add('approval.present', 'fail',
    'NOT_READY: no lead approval record. A designated human lead must approve the exact graph and '
    + 'profile digests before startup. doctor will not create it.',
    { approvalFile: config.approvalFile });
}

// -------------------------------------------------------------- required paths
for (const [id, path, kind] of [
  ['paths.baseline', config.baselineRepository, 'baseline repository'],
  ['paths.trusted', config.trustedRoot, 'trusted source root'],
  ['paths.private', config.privateRoot, 'private assembly root'],
]) {
  if (!path) { add(id, 'fail', `${kind} is not configured`); continue; }
  try {
    const s = await stat(path);
    add(id, s.isDirectory() ? 'pass' : 'fail',
      s.isDirectory() ? `${kind} present` : `${kind} exists but is not a directory`, { path });
  } catch (error) {
    // privateRoot is created by the launcher on demand; absence is not fatal.
    const soft = id === 'paths.private' && error.code === 'ENOENT';
    add(id, soft ? 'pass' : 'fail',
      soft ? `${kind} not yet created; the launcher creates it on demand` : `${kind} is missing`, { path });
  }
}

// -------------------------------------------------------------------- token
try {
  const s = await stat(config.tokenFile);
  const mode = s.mode & 0o777;
  const ownedByMe = s.uid === process.getuid?.();
  const ok = s.isFile() && mode === 0o600 && ownedByMe;
  // The value is never read and never printed; only its metadata is inspected.
  add('token.file', ok ? 'pass' : 'fail',
    ok
      ? 'token is a regular file, owned by the current user, mode 0600 (value not read)'
      : `token file must be a regular file owned by the current user with mode 0600; observed mode ${mode.toString(8)}`,
    { isRegularFile: s.isFile(), mode: mode.toString(8), ownedByCurrentUser: ownedByMe });
} catch {
  add('token.file', 'fail', 'token file is missing; preparation creates it', { tokenFile: config.tokenFile });
}

// ----------------------------------------------------------------- database
const databaseUrlFile = join(root, 'database-url');
let databaseUrl = null;
try {
  const s = await stat(databaseUrlFile);
  const mode = s.mode & 0o777;
  databaseUrl = (await readFile(databaseUrlFile, 'utf8')).trim();
  add('db.urlFile', mode === 0o600 ? 'pass' : 'fail',
    mode === 0o600 ? 'private database-url file present, mode 0600' : `database-url must be mode 0600; observed ${mode.toString(8)}`,
    { target: redactUrl(databaseUrl) });
} catch {
  add('db.urlFile', 'fail', 'no private database-url file in the prepared root; the launcher requires one');
}

if (databaseUrl) {
  let pool = null;
  try {
    const { createPool } = await import('../apps/server/dist/pool.js');
    const { readMigrations, migrationLedgerExists, readAppliedMigrations, validateHistory } =
      await import('../apps/server/dist/migrate.js');
    pool = createPool(databaseUrl);
    const client = await pool.connect();
    try {
      const who = await client.query('SELECT current_database() AS db, current_user AS usr, version() AS v');
      add('db.reachable', 'pass', `database reachable: ${who.rows[0].db} as ${who.rows[0].usr}`, {
        target: redactUrl(databaseUrl), server: String(who.rows[0].v).split(' ').slice(0, 2).join(' '),
      });

      // READ ONLY. migrationLedgerExists uses to_regclass and creates nothing.
      const ledgerPresent = await migrationLedgerExists(client);
      if (!ledgerPresent) {
        add('db.migrations', 'fail',
          'NOT_READY: the migration ledger does not exist. The launcher applies forward migrations; '
          + 'doctor will not create or migrate anything.',
          { note: 'checked with to_regclass; no table was created' });
      } else {
        const applied = await readAppliedMigrations(client);
        const source = readMigrations();
        const problems = validateHistory(source, applied);
        const pending = source.length - applied.length;
        add('db.migrations', problems.length === 0 && pending === 0 ? 'pass' : 'fail',
          problems.length > 0
            ? `migration history is inconsistent with the source migrations`
            : pending > 0
              ? `${pending} migration(s) pending; the launcher would apply them`
              : `migration history is complete and consistent (${applied.length} applied)`,
          { applied: applied.length, available: source.length, problems });
      }
    } finally {
      client.release();
    }
  } catch (error) {
    add('db.reachable', 'fail', `database is not reachable: ${error.code ?? error.name}`,
      { target: redactUrl(databaseUrl) });
  } finally {
    await pool?.end?.().catch(() => {});
  }
}

// --------------------------------------------------------------------- port
const port = config.port;
const portBusy = await new Promise((resolvePort) => {
  const probe = createServer();
  probe.once('error', (error) => { probe.close(); resolvePort(error.code === 'EADDRINUSE' || error.code === 'EACCES'); });
  probe.listen(port, HOST, () => probe.close(() => resolvePort(false)));
});

if (running) {
  add('port.state', portBusy ? 'pass' : 'fail',
    portBusy
      ? `${HOST}:${port} is in use, as expected for a running server`
      : `NOT_READY: --running was requested but nothing is listening on ${HOST}:${port}`);
} else {
  add('port.state', portBusy ? 'fail' : 'pass',
    portBusy
      ? `NOT_READY: ${HOST}:${port} is already in use, so a fresh start would fail to bind. `
        + 'doctor will not stop the owner. Prepare with a different --port, or use --running.'
      : `${HOST}:${port} is free, so a start could bind it. This is a probe, not a reservation: `
        + 'the launcher must still handle EADDRINUSE.');
}

// --------------------------------------------- running mode: authenticated probe
if (running && portBusy) {
  const base = `http://${HOST}:${port}`;
  // /readyz may not exist on an older server. Absence is a reported LIMIT, not a failure of the
  // server under test, and never a pass.
  try {
    const res = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(4000) });
    if (res.status === 404) {
      add('server.readyz', 'unknown',
        'LIMIT: this server exposes no /readyz endpoint, so readiness could not be probed directly. '
        + 'Re-check once the integrated service provides it.');
    } else if (res.status === 501) {
      // Explicitly called out: a stub is not capability.
      add('server.readyz', 'fail',
        'NOT_READY: /readyz answered 501. A stub endpoint is not a ready capability.');
    } else {
      let body = null;
      try { body = await res.json(); } catch { /* non-JSON is reported below */ }
      add('server.readyz', res.ok ? 'pass' : 'fail',
        res.ok ? `/readyz answered ${res.status}` : `/readyz answered ${res.status}`,
        { status: res.status, body });
    }
  } catch (error) {
    add('server.readyz', 'unknown', `could not reach /readyz: ${error.name}`);
  }

  // Authenticated capability: an unauthenticated request MUST be refused. This asserts the guard
  // without ever sending or printing a credential.
  try {
    const res = await fetch(`${base}/demo/context`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: config.bindings?.[0]?.sessionId, taskId: config.bindings?.[0]?.taskId }),
      signal: AbortSignal.timeout(4000),
    });
    add('server.authGuard', res.status === 401 || res.status === 403 ? 'pass' : 'fail',
      res.status === 401 || res.status === 403
        ? `unauthenticated context request was correctly refused (${res.status})`
        : `unauthenticated context request returned ${res.status}; it must be refused`,
      { status: res.status });
  } catch (error) {
    add('server.authGuard', 'unknown', `could not probe the auth guard: ${error.name}`);
  }
}

// -------------------------------------------------------------------- report
await emit();

async function emit() {
  const failed = checks.filter((c) => c.status === 'fail');
  const unknown = checks.filter((c) => c.status === 'unknown');
  const ready = failed.length === 0;
  const verdict = ready ? (unknown.length === 0 ? 'READY' : 'READY_WITH_UNKNOWNS') : 'NOT_READY';
  const summary = {
    verdict,
    mode: running ? 'running' : 'startup',
    configFile,
    passed: checks.filter((c) => c.status === 'pass').length,
    failed: failed.length,
    unknown: unknown.length,
    checks,
    note: 'Read-only preflight. Nothing was created, migrated, installed, stopped or repaired. '
      + 'This is not whole-server acceptance and says nothing about multi-machine access.',
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    const mark = { pass: 'PASS   ', fail: 'FAIL   ', unknown: 'UNKNOWN' };
    process.stdout.write(`cocurrent doctor - ${verdict} (${summary.mode} mode)\n`);
    process.stdout.write(`config: ${configFile}\n\n`);
    for (const c of checks) process.stdout.write(`  ${mark[c.status]} ${c.id.padEnd(20)} ${c.summary}\n`);
    process.stdout.write(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.unknown} unknown\n`);
    process.stdout.write(`${summary.note}\n`);
  }
  // Truthful exit status: 0 ready, 1 not ready, 3 ready but with unobservable checks.
  process.exit(verdict === 'READY' ? 0 : verdict === 'NOT_READY' ? 1 : 3);
}
