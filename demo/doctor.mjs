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
import { readFile, lstat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';

const run = promisify(execFile);

/**
 * Explicit OS/architecture normalization.
 *
 * Node says `x64`, Docker says `amd64`, uname says `x86_64`, and ARM appears as both `arm64` and
 * `aarch64`. The previous check compared them with `String.endsWith`, so an intended AMD64 host
 * failed: "linux/amd64".endsWith("x64") is false. Suffix matching is also wrong in the other
 * direction, since "arm64" ends with "64" too. Pairs are normalized and compared explicitly.
 *
 * An identity this table does not recognise is UNKNOWN, never a pass. Nothing here is evidence
 * that Linux AMD64 execution works; on this Mac it is metadata about a daemon and an image.
 */
const OS_NAMES = new Map([['linux', 'linux'], ['darwin', 'darwin'], ['windows', 'windows']]);
const ARCH_NAMES = new Map([
  ['amd64', 'amd64'], ['x64', 'amd64'], ['x86_64', 'amd64'],
  ['arm64', 'arm64'], ['aarch64', 'arm64'],
]);

/** @returns {{os:string, arch:string, source:string}|null} null when unrecognised. */
function normalizePlatform(os, arch, source) {
  const o = OS_NAMES.get(String(os ?? '').trim().toLowerCase());
  const a = ARCH_NAMES.get(String(arch ?? '').trim().toLowerCase());
  return o && a ? { os: o, arch: a, source } : null;
}

const showPlatform = (p) => (p === null ? 'unrecognised' : `${p.os}/${p.arch}`);

/** Refuse to parse an unbounded body from a service that may not be the one we expect. */
const MAX_BODY_BYTES = 64 * 1024;
/** Only these check names are echoed, and only after sanitization. */
const MAX_REPORTED_CHECKS = 12;
const RECOGNISED_READY_STATES = new Set(['ready', 'setup_required', 'not_ready']);

/** Bound and strip anything that is not plain printable ASCII before it reaches a report. */
const sanitize = (value, max = 60) =>
  String(value).replace(/[^\x20-\x7E]/g, '?').slice(0, max);

/** Fixed vocabulary for a JSON document's root type. Never echoes the document's own content. */
const describeJsonRoot = (value) =>
  value === null ? 'null' : Array.isArray(value) ? 'an array' : `a ${typeof value}`;

/**
 * The readiness inventory the service actually publishes (`serviceReadiness` in
 * apps/server/src/service.ts, served by apps/server/src/demo-server.ts).
 *
 * Counting entries was not a contract check: `checks: []` and a lone unrelated `db` entry both
 * satisfied "ready with N consistent check(s)". A response that omits any of these has not answered
 * the contract, however cheerful its `ready` flag is.
 */
const REQUIRED_READINESS_CHECKS = Object.freeze([
  'database', 'migrations', 'bootstrap', 'worker_ownership',
  'capabilities', 'source_blob_storage', 'bound_sessions', 'scheduler',
]);
const REQUIRED_READINESS_SET = new Set(REQUIRED_READINESS_CHECKS);

/**
 * Read at most `max` BYTES from a response, counting UTF-8 bytes as they arrive and cancelling the
 * stream the instant the bound is crossed.
 *
 * `await res.text()` buffered the entire body and then measured `String.length`, which counts
 * UTF-16 code units: a complete response padded with 30,000 CJK characters is 90,556 bytes but only
 * 30,556 code units, so an over-sized body was read in full and accepted. Content-Length is never
 * consulted - it comes from the same service whose body is in question, and is absent under chunked
 * transfer encoding.
 *
 * The caller's AbortSignal still governs: aborting errors the body stream, so the timeout applies
 * to the whole read and not merely to the response headers.
 */
async function readBoundedBody(res, max) {
  if (!res.body) return { overLimit: false, bytes: 0, buffer: Buffer.alloc(0) };
  const reader = res.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      // Stop consuming. Nothing read so far is decoded or parsed.
      await reader.cancel('body exceeds the preflight bound');
      return { overLimit: true, bytes };
    }
    chunks.push(Buffer.from(value)); // copies; the stream may reuse `value`'s backing store
  }
  return { overLimit: false, bytes, buffer: Buffer.concat(chunks) };
}

/**
 * Validate the readiness response against the service's actual contract:
 * `{ status: "ready"|"setup_required"|"not_ready", ready: boolean, checks: [{name, ok, detail}] }`.
 *
 * READY requires ALL of: ready === true (strictly boolean), a recognised state, that state being
 * exactly "ready", a checks array, every entry well formed, the complete required inventory present
 * exactly once, no entries outside the contract, and every entry ok. A 200 carrying ready:false, a
 * contradictory check, an empty inventory or arbitrary text is never READY.
 *
 * DIAGNOSTICS ARE FIXED TEXT. Service-supplied strings are never quoted back, not even sanitized:
 * a printable-ASCII marker survives `sanitize` unchanged, so echoing an unrecognised state under a
 * sanitization claim puts service-chosen text into an operator's report. Only names drawn from the
 * fixed required inventory, and the three literal state words, are ever printed.
 *
 * @returns {string[]} bounded problem descriptions; empty means the body meets the contract.
 */
function validateReadiness(body) {
  const problems = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return [`response root is ${describeJsonRoot(body)}, not a JSON object`];
  }
  if (body.ready !== true) {
    problems.push(typeof body.ready === 'boolean'
      ? 'ready is false'
      : 'ready is missing or not a boolean');
  }
  if (typeof body.status !== 'string') {
    problems.push('state is missing or not a string');
  } else if (!RECOGNISED_READY_STATES.has(body.status)) {
    // The value itself is deliberately NOT reported.
    problems.push(`state is not one of: ${[...RECOGNISED_READY_STATES].join(', ')}`);
  } else if (body.status !== 'ready') {
    problems.push(`state is "${body.status}", not "ready"`); // one of three known literals
  }
  if (!Array.isArray(body.checks)) {
    problems.push('checks is missing or not an array');
    return problems.slice(0, MAX_REPORTED_CHECKS);
  }

  const wellFormed = [];
  let malformed = 0;
  for (const entry of body.checks) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.name !== 'string' || typeof entry.ok !== 'boolean'
      || typeof entry.detail !== 'string') {
      malformed += 1;
    } else {
      wellFormed.push(entry);
    }
  }
  if (malformed > 0) problems.push(`${malformed} check(s) are malformed`);

  // Inventory. Names are matched against the fixed list, and only names from that list are printed.
  const counts = new Map();
  for (const entry of wellFormed) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  const absent = REQUIRED_READINESS_CHECKS.filter((name) => !counts.has(name));
  const duplicated = REQUIRED_READINESS_CHECKS.filter((name) => (counts.get(name) ?? 0) > 1);
  let unrelated = 0;
  for (const [name, n] of counts) if (!REQUIRED_READINESS_SET.has(name)) unrelated += n;
  if (absent.length > 0) {
    problems.push(`${absent.length} required check(s) absent: ${absent.join(', ')}`);
  }
  if (duplicated.length > 0) {
    problems.push(`${duplicated.length} required check(s) reported more than once: ${duplicated.join(', ')}`);
  }
  if (unrelated > 0) {
    problems.push(`${unrelated} entr${unrelated === 1 ? 'y is' : 'ies are'} not part of the readiness contract`);
  }

  const failing = wellFormed.filter((entry) => entry.ok !== true);
  if (failing.length > 0) {
    const named = failing.filter((entry) => REQUIRED_READINESS_SET.has(entry.name)).map((entry) => entry.name);
    problems.push(named.length === failing.length
      ? `${failing.length} check(s) not ok: ${named.slice(0, MAX_REPORTED_CHECKS).join(', ')}`
      : `${failing.length} check(s) not ok, ${named.length} of them within the contract`
        + (named.length > 0 ? `: ${named.slice(0, MAX_REPORTED_CHECKS).join(', ')}` : ''));
  }
  return problems.slice(0, MAX_REPORTED_CHECKS);
}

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
} catch (error) {
  add('config.readable', 'fail', `cannot read or parse the prepared config: ${error.code ?? error.name}`, { configFile });
  await emit();
}
// The ROOT must be an object before any property is read. `null`, an array, a string, a number and
// a boolean are all valid JSON documents: `config[field]` throws a TypeError on null and silently
// yields undefined on the rest, so a hand-edited config produced a stack trace and no JSON report
// instead of a named refusal. Only the root TYPE is described; its content is never echoed.
if (config === null || typeof config !== 'object' || Array.isArray(config)) {
  add('config.readable', 'fail',
    `the prepared config must be a JSON object; its root is ${describeJsonRoot(config)}`, { configFile });
  await emit();
}
add('config.readable', 'pass', 'prepared config parsed', { configFile, root });

for (const field of ['projectId', 'epochId', 'baseCommit', 'bindings', 'graphFile', 'profileFile', 'tokenFile', 'host', 'port']) {
  if (config[field] === undefined) add('config.shape', 'fail', `config is missing required field: ${field}`);
}
if (!checks.some((c) => c.id === 'config.shape')) {
  add('config.shape', 'pass', 'config carries every required field');
}

// Bindings are operator-editable, so a malformed value must produce a NAMED failure rather than a
// TypeError from `.map` on a non-array or a missing property.
if (!Array.isArray(config.bindings) || config.bindings.length === 0) {
  add('config.bindings', 'fail', 'config.bindings must be a non-empty array');
} else {
  const bad = config.bindings.filter(
    (b) => b === null || typeof b !== 'object'
      || typeof b.sessionId !== 'string' || b.sessionId === ''
      || typeof b.taskId !== 'string' || b.taskId === ''
      || typeof b.worktree !== 'string' || b.worktree === '',
  );
  add('config.bindings', bad.length === 0 ? 'pass' : 'fail',
    bad.length === 0
      ? `${config.bindings.length} binding(s) carry a sessionId, taskId and worktree`
      : `${bad.length} of ${config.bindings.length} binding(s) are malformed`,
    bad.length === 0
      ? { bindings: config.bindings.map((b) => `${sanitize(b.sessionId, 40)}/${sanitize(b.taskId, 40)}`) }
      : {});
}

// The port is used to bind. A non-integer or out-of-range value must be refused BEFORE any listen
// attempt, which would otherwise throw ERR_SOCKET_BAD_PORT out of the probe.
const portValid = Number.isSafeInteger(config.port) && config.port >= 1024 && config.port <= 65535;
add('config.port', portValid ? 'pass' : 'fail',
  portValid
    ? `configured port ${config.port} is a usable integer`
    : `config.port must be an integer between 1024 and 65535; found ${sanitize(JSON.stringify(config.port ?? null), 24)}`);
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

// The RUNNER owns the supported-platform policy. Importing `demoRuntimeViolation` keeps one
// decision in one place: a second copy here would drift, and doctor passing what the runner refuses
// is exactly the failure being corrected. The runner is not modified to suit doctor. If the module
// cannot be loaded the comparison is UNKNOWN, never a pass.
let demoRuntimeViolation = null;
try {
  ({ demoRuntimeViolation } = await import('../apps/runner/src/demo-runner.ts'));
} catch { /* reported at the point of use */ }
try {
  const { stdout: ver } = await run(
    'docker', ['version', '--format', '{{.Server.Version}}|{{.Server.Os}}|{{.Server.Arch}}'], { timeout: 20_000 },
  );
  const [engine, daemonOs, daemonArch] = ver.trim().split('|');
  const daemon = normalizePlatform(daemonOs, daemonArch, 'docker daemon');
  add('docker.available', 'pass', `docker engine ${engine} responded`);
  add('docker.daemonPlatform', daemon === null ? 'unknown' : 'pass',
    daemon === null
      ? `docker daemon reported an unrecognised platform (${String(daemonOs)}/${String(daemonArch)}); it cannot be compared`
      : `docker daemon platform ${showPlatform(daemon)}`,
    { raw: `${String(daemonOs)}/${String(daemonArch)}`, normalized: showPlatform(daemon) });

  // The prepared config names the reference that will actually be run. Inspect THAT, rather than
  // rebuilding a different reference from the profile digest and hoping they agree.
  const imageRef = config.imageRef;
  if (typeof imageRef !== 'string' || imageRef === '') {
    add('docker.image', 'fail', 'config.imageRef is missing, so the runner image cannot be identified');
  } else {
    // The profile pins the digest; the config names the ref. The runner's rule
    // (apps/runner/src/demo-runner.ts, verifyDemoJob) is an EXACT digest reference:
    // `imageRef.split('@').length !== 2 || imageRef.split('@')[1] !== runnerImageDigest` refuses.
    //
    // `includes()` was strictly weaker and accepted references the runner refuses:
    //   example/sha256:<approved hex>   - a mutable TAG that merely looks like a digest
    //   node@<approved digest>-suffix   - a different digest with the approved one as a prefix
    // Doctor must not pass what the runner will refuse, and the runner is not relaxed to match.
    const pinned = profile?.runnerImageDigest;
    const pinnedValid = typeof pinned === 'string' && /^sha256:[a-f0-9]{64}$/.test(pinned);
    const refParts = imageRef.split('@');
    const exactRef = pinnedValid && refParts.length === 2 && refParts[1] === pinned;
    add('docker.imageRefMatchesProfile', exactRef ? 'pass' : 'fail',
      exactRef
        ? 'config.imageRef is an exact digest reference to the digest pinned by the approved profile'
        : !pinnedValid
          ? 'the approved profile does not pin a well-formed sha256:<64 hex> digest, so no reference can match it'
          : refParts.length !== 2
            ? 'config.imageRef is not a digest reference: it must carry exactly one "@" followed by the pinned digest'
            : 'config.imageRef names a different digest than the approved profile pins',
      { imageRef, pinnedDigest: pinnedValid ? pinned : null, atSigns: refParts.length - 1 });

    try {
      // Inspect only. Never pulls: an absent image is a reportable state, not something to fix.
      const { stdout: inspected } = await run(
        'docker', ['image', 'inspect', imageRef, '--format', '{{.Os}}|{{.Architecture}}|{{index .RepoDigests 0}}'],
        { timeout: 30_000 },
      );
      const [imgOs, imgArch, resolvedDigest] = inspected.trim().split('|');
      const image = normalizePlatform(imgOs, imgArch, 'pinned image');
      add('docker.image', 'pass', `pinned runner image present locally (${showPlatform(image)})`,
        { imageRef, resolvedDigest, raw: `${String(imgOs)}/${String(imgArch)}` });

      // THREE-WAY agreement, not two. Comparing only daemon against image let a matched pair of
      // the WRONG platform pass: an AMD64 daemon with an AMD64 image satisfied an unchanged
      // linux/arm64 approved profile, as did a windows/arm64 pair against a linux profile. The
      // approved profile decides what may run; the daemon and the image must both satisfy IT.
      //
      // Alias normalization is kept and applied first, so x64/x86_64/amd64 and aarch64/arm64 are
      // recognised as the same architecture before the runner's policy sees them.
      const approvedPlatform = typeof profile?.limits?.platform === 'string' ? profile.limits.platform : null;
      if (image === null) {
        add('docker.imagePlatform', 'unknown',
          `the pinned image reported an unrecognised platform (${sanitize(`${String(imgOs)}/${String(imgArch)}`, 40)})`);
      } else if (daemon === null) {
        add('docker.imagePlatform', 'unknown',
          `image platform ${showPlatform(image)} could not be compared: the daemon platform is unrecognised`);
      } else if (approvedPlatform === null) {
        add('docker.imagePlatform', 'unknown',
          'the approved profile declares no limits.platform, so there is nothing to compare the daemon and image against',
          { daemon: showPlatform(daemon), image: showPlatform(image) });
      } else if (typeof demoRuntimeViolation !== 'function') {
        add('docker.imagePlatform', 'unknown',
          "the runner's platform policy could not be loaded, so agreement could not be decided",
          { daemon: showPlatform(daemon), image: showPlatform(image) });
      } else {
        // Returns null when the approved platform is supported AND both observations equal it.
        const violation = demoRuntimeViolation(approvedPlatform, showPlatform(daemon), showPlatform(image));
        add('docker.imagePlatform', violation === null ? 'pass' : 'fail',
          violation === null
            ? `approved profile, docker daemon and pinned image all agree: ${sanitize(approvedPlatform, 32)}`
            : `daemon or image do not satisfy the approved platform: ${sanitize(violation, 120)}`,
          { approved: sanitize(approvedPlatform, 32), daemon: showPlatform(daemon), image: showPlatform(image),
            note: 'metadata agreement on this host; NOT evidence that Linux AMD64 execution works here' });
      }
    } catch {
      add('docker.image', 'fail',
        'pinned runner image is NOT present locally; a check would fail at run time',
        { imageRef, remedy: 'pull it deliberately before starting; doctor will not pull' });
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
    const s0 = await lstat(path);
    add(id, s0.isDirectory() ? 'pass' : 'fail',
      s0.isDirectory() ? `${kind} present` : `${kind} exists but is not a directory`, { path });
  } catch (error) {
    // privateRoot is created by the launcher on demand; absence is not fatal.
    const soft = id === 'paths.private' && error.code === 'ENOENT';
    add(id, soft ? 'pass' : 'fail',
      soft ? `${kind} not yet created; the launcher creates it on demand` : `${kind} is missing`, { path });
  }
}

// -------------------------------------------------------------------- token
// Mirrors the service's own rule in apps/server/src/demo-server.ts: lstat (never stat, so a symlink
// is seen rather than followed), refuse a symlink, require a regular file owned by this user, and
// require an owner-only mode.
try {
  const s0 = await lstat(config.tokenFile);
  const mode = s0.mode & 0o777;
  const symlink = s0.isSymbolicLink();
  const ownedByMe = s0.uid === process.getuid?.();
  const ok = !symlink && s0.isFile() && mode === 0o600 && ownedByMe;
  // The value is never read and never printed; only its metadata is inspected.
  add('token.file', ok ? 'pass' : 'fail',
    ok
      ? 'token is a regular file, owned by the current user, mode 0600 (value not read)'
      : symlink
        ? 'token path is a SYMLINK; the service refuses to follow it'
        : !s0.isFile()
          ? 'token path exists and is not a regular file'
          : !ownedByMe
            ? 'token file is not owned by the current user'
            : `token file must be mode 0600; observed ${mode.toString(8)}`,
    { isSymbolicLink: symlink, isRegularFile: s0.isFile(), mode: mode.toString(8), ownedByCurrentUser: ownedByMe });
} catch {
  add('token.file', 'fail', 'token file is missing; preparation creates it', { tokenFile: config.tokenFile });
}

// ----------------------------------------------------------------- database
const databaseUrlFile = join(root, 'database-url');
let databaseUrl = null;
try {
  // The service's rule (demo/service/start.mjs) is lstat + regular file + no group/other bits.
  // Requiring exactly 0600 would wrongly fail a 0400 file the service accepts, so match it exactly.
  const s0 = await lstat(databaseUrlFile);
  const mode = s0.mode & 0o777;
  const priv = s0.isFile() && !s0.isSymbolicLink() && (mode & 0o077) === 0;
  if (priv) databaseUrl = (await readFile(databaseUrlFile, 'utf8')).trim();
  add('db.urlFile', priv ? 'pass' : 'fail',
    priv
      ? `private database-url file present, mode ${mode.toString(8)} (no group or other access)`
      : s0.isSymbolicLink()
        ? 'database-url is a SYMLINK; the service refuses it'
        : !s0.isFile()
          ? 'database-url exists and is not a regular file'
          : `database-url must have no group or other access; observed ${mode.toString(8)}`,
    priv ? { target: redactUrl(databaseUrl) } : { mode: mode.toString(8) });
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
// A malformed port was already named above; attempting to listen on it would throw instead.
const portBusy = !portValid ? null : await new Promise((resolvePort) => {
  const probe = createServer();
  probe.once('error', (error) => { probe.close(); resolvePort(error.code === 'EADDRINUSE' || error.code === 'EACCES'); });
  probe.listen(port, HOST, () => probe.close(() => resolvePort(false)));
});

if (!portValid) {
  add('port.state', 'unknown', 'port state was not probed because config.port is not a usable integer');
} else if (running) {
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
if (running && portValid && portBusy) {
  const base = `http://${HOST}:${port}`;
  // /readyz may not exist on an older server. Absence is a reported LIMIT, not a failure of the
  // server under test, and never a pass.
  try {
    const res = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(4000) });
    if (res.status === 404) {
      add('server.readyz', 'unknown',
        'LIMIT: this server exposes no /readyz endpoint, so readiness could not be probed directly.');
    } else if (res.status === 501) {
      // A stub is not a capability, at any status.
      add('server.readyz', 'fail',
        'NOT_READY: /readyz answered 501. A stub endpoint is not a ready capability.');
    } else {
      // HTTP 200 alone proves only that something answered. The response SHAPE and its content
      // decide readiness. An untrusted body is never echoed: only counts, and the names of failing
      // checks, bounded and sanitized.
      const read = await readBoundedBody(res, MAX_BODY_BYTES);
      if (read.overLimit) {
        add('server.readyz', 'fail',
          `/readyz sent more than the ${MAX_BODY_BYTES} byte bound; the read was cancelled and nothing was decoded`,
          { status: res.status, bytesBeforeCancel: read.bytes });
      } else {
        let body = null;
        try { body = JSON.parse(read.buffer.toString('utf8')); } catch { body = undefined; }
        if (body === undefined) {
          add('server.readyz', 'fail', `/readyz answered ${res.status} with a body that is not valid JSON`);
        } else {
          const problems = validateReadiness(body);
          if (problems.length > 0) {
            add('server.readyz', 'fail',
              `/readyz answered ${res.status} but its content does not meet the readiness contract`,
              { status: res.status, problems });
          } else if (res.status !== 200) {
            add('server.readyz', 'fail',
              `/readyz reported ready but answered HTTP ${res.status}; status and content disagree`,
              { status: res.status });
          } else {
            add('server.readyz', 'pass',
              `/readyz reports state "ready" with ${body.checks.length} consistent check(s)`,
              { status: res.status, checks: body.checks.length,
                note: 'readiness is CONFIGURED CAPABILITY; it is not a passing application check' });
          }
        }
      }
    }
  } catch (error) {
    // A timeout or refused connection is unobservable, not a pass and not a proven failure.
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
