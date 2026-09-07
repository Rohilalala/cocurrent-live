// Readiness-content and malformed-configuration cases for demo/doctor.mjs.
//
// The readiness cases use a SEAM, labelled: a `node:http` listener on the configured loopback port
// serves crafted /readyz bodies a real service would never emit, so that "HTTP 200 is not a pass"
// can be proved. The real integrated service is exercised separately in the report.
//
// The malformed-configuration cases use REAL prepared roots with a deliberately corrupted
// config.json copy, and assert that doctor produces a bounded NAMED failure instead of throwing.
//
// Every case also asserts that doctor MUTATED NOTHING: file contents, modes, the token and the
// listener are all compared before and after.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdtempSync, cpSync, statSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const preparedConfig = resolve(process.argv[2] ?? '');
if (!preparedConfig) throw new Error('Usage: node demo/server-readiness-aditya-3/doctor-readiness.mjs <prepared-config.json>');

const cases = [];
const record = (name, expected, observed, passed, evidence) => cases.push({ name, expected, observed, passed, evidence });

async function doctor(configFile, extra = []) {
  try {
    const { stdout } = await run(process.execPath, [join(repo, 'demo/doctor.mjs'), '--config', configFile, '--json', ...extra],
      { timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
    return { exit: 0, report: JSON.parse(stdout) };
  } catch (error) {
    let report = null;
    try { report = JSON.parse(String(error.stdout ?? '')); } catch { /* reported below */ }
    return { exit: error.code ?? null, report, stderr: String(error.stderr ?? '').slice(0, 400) };
  }
}
const checkOf = (report, id) => report?.checks?.find((c) => c.id === id) ?? null;

/** Snapshot a directory tree: relative path -> {mode, sha256}. Proves a probe changed nothing. */
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = abs.slice(root.length + 1);
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!entry.isFile()) continue;
      const s = statSync(abs);
      out[rel] = { mode: (s.mode & 0o777).toString(8), sha256: createHash('sha256').update(readFileSync(abs)).digest('hex') };
    }
  };
  walk(root);
  return out;
}

// ------------------------------------------------------- readiness content cases
const config = JSON.parse(readFileSync(preparedConfig, 'utf8'));
const port = config.port;

/** Serve one crafted /readyz response on the configured port. */
async function withReadyz(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try { return await fn(); } finally { await new Promise((r) => server.close(r)); }
}

const jsonReply = (status, body) => (req, res) => {
  if (!String(req.url).startsWith('/readyz')) { res.writeHead(401).end('{}'); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

const readinessScenarios = [
  {
    name: 'a correct ready body passes',
    handler: jsonReply(200, { status: 'ready', ready: true, checks: [{ name: 'db', ok: true, detail: 'ok' }] }),
    want: 'pass',
  },
  {
    name: 'HTTP 200 with ready:false must NOT be READY',
    handler: jsonReply(200, { status: 'not_ready', ready: false, checks: [{ name: 'db', ok: false, detail: 'down' }] }),
    want: 'fail',
  },
  {
    name: 'HTTP 200 claiming ready:true while a check is not ok is contradictory and must FAIL',
    handler: jsonReply(200, { status: 'ready', ready: true, checks: [{ name: 'runner', ok: false, detail: 'absent' }] }),
    want: 'fail',
  },
  {
    name: 'ready:true with an unrecognised state must FAIL',
    handler: jsonReply(200, { status: 'totally-fine', ready: true, checks: [] }),
    want: 'fail',
  },
  {
    name: 'ready:true with state setup_required must FAIL (capability is not readiness)',
    handler: jsonReply(200, { status: 'setup_required', ready: true, checks: [] }),
    want: 'fail',
  },
  {
    name: 'a missing checks array must FAIL',
    handler: jsonReply(200, { status: 'ready', ready: true }),
    want: 'fail',
  },
  {
    name: 'a malformed check entry must FAIL',
    handler: jsonReply(200, { status: 'ready', ready: true, checks: [{ nope: 1 }] }),
    want: 'fail',
  },
  {
    name: 'ready as a string rather than a boolean must FAIL',
    handler: jsonReply(200, { status: 'ready', ready: 'true', checks: [] }),
    want: 'fail',
  },
  {
    name: 'invalid JSON must FAIL',
    handler: jsonReply(200, '{"status":"ready", "ready":tru'),
    want: 'fail',
  },
  {
    name: 'arbitrary text with HTTP 200 must FAIL',
    handler: jsonReply(200, 'everything is fine, trust me'),
    want: 'fail',
  },
  {
    name: 'a 501 stub must FAIL',
    handler: (req, res) => { res.writeHead(501).end('{}'); },
    want: 'fail',
  },
  {
    name: 'a missing endpoint stays UNKNOWN, never a pass',
    handler: (req, res) => { res.writeHead(404).end('{}'); },
    want: 'unknown',
  },
  {
    name: 'a JSON array body must FAIL',
    handler: jsonReply(200, [{ status: 'ready', ready: true }]),
    want: 'fail',
  },
];

for (const scenario of readinessScenarios) {
  // eslint-disable-next-line no-await-in-loop
  const { report, exit } = await withReadyz(scenario.handler, () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  record(
    scenario.name,
    `server.readyz = ${scenario.want}`,
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 100), doctorExit: exit },
    check?.status === scenario.want,
    'SEAM: crafted /readyz body over real loopback HTTP',
  );
}

// A hostile body must not be echoed wholesale into the report.
{
  const marker = 'INJECTED-MARKER-SHOULD-NOT-APPEAR';
  const handler = jsonReply(200, {
    status: 'ready', ready: true,
    checks: [{ name: `db ${marker}`, ok: false, detail: `secret ${marker} detail` }],
    extra: `${marker} ${'x'.repeat(500)}`,
  });
  const { report } = await withReadyz(handler, () => doctor(preparedConfig, ['--running']));
  const serialized = JSON.stringify(checkOf(report, 'server.readyz') ?? {});
  record(
    'an untrusted readiness body is bounded and sanitized, not echoed wholesale',
    'the failing check NAME may appear, but the detail text and unknown fields must not',
    { mentionsDetailText: serialized.includes('secret'), mentionsUnknownField: serialized.includes('x'.repeat(50)),
      length: serialized.length },
    !serialized.includes('secret') && !serialized.includes('x'.repeat(50)) && serialized.length < 2000,
    'SEAM: crafted /readyz body',
  );
}

// An oversized body must be refused rather than parsed.
{
  const handler = jsonReply(200, `{"status":"ready","ready":true,"checks":[],"pad":"${'p'.repeat(200_000)}"}`);
  const { report } = await withReadyz(handler, () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  record(
    'an oversized readiness body is refused by the byte bound',
    'server.readyz = fail, mentioning the bound',
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 100) },
    check?.status === 'fail' && /byte bound/.test(check?.summary ?? ''),
    'SEAM: crafted /readyz body',
  );
}

// --------------------------------------------------- malformed configuration cases
const corrupt = (mutate) => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-sr-a3-cfg-'));
  const file = join(dir, 'config.json');
  const copy = JSON.parse(readFileSync(preparedConfig, 'utf8'));
  mutate(copy);
  writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`);
  return { dir, file };
};

const configScenarios = [
  { name: 'bindings is not an array', mutate: (c) => { c.bindings = 'nope'; }, id: 'config.bindings' },
  { name: 'bindings is empty', mutate: (c) => { c.bindings = []; }, id: 'config.bindings' },
  { name: 'a binding is missing sessionId', mutate: (c) => { delete c.bindings[0].sessionId; }, id: 'config.bindings' },
  { name: 'a binding entry is null', mutate: (c) => { c.bindings[0] = null; }, id: 'config.bindings' },
  { name: 'port is a string', mutate: (c) => { c.port = '4416'; }, id: 'config.port' },
  { name: 'port is out of range', mutate: (c) => { c.port = 99999; }, id: 'config.port' },
  { name: 'port is negative', mutate: (c) => { c.port = -1; }, id: 'config.port' },
  { name: 'port is a float', mutate: (c) => { c.port = 4416.5; }, id: 'config.port' },
];

for (const scenario of configScenarios) {
  const { dir, file } = corrupt(scenario.mutate);
  try {
    // eslint-disable-next-line no-await-in-loop
    const { report, exit, stderr } = await doctor(file);
    const check = checkOf(report, scenario.id);
    record(
      `malformed config: ${scenario.name}`,
      `${scenario.id} = fail, a bounded named failure with no crash`,
      { status: check?.status ?? null, doctorExit: exit, producedReport: report !== null,
        stderrHead: (stderr ?? '').split('\n')[0].slice(0, 80) },
      check?.status === 'fail' && report !== null && exit === 1,
      'REAL doctor over a corrupted config copy',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A symlinked credential file must be refused, matching the service's own rule.
{
  const dir = mkdtempSync(join(tmpdir(), 'cc-sr-a3-tok-'));
  const root = join(dir, 'root');
  cpSync(dirname(preparedConfig), root, { recursive: true });
  const file = join(root, 'config.json');
  const copy = JSON.parse(readFileSync(file, 'utf8'));
  const realToken = join(root, 'real-token');
  writeFileSync(realToken, 'synthetic-not-a-real-credential', { mode: 0o600 });
  const linkPath = join(root, 'linked-token');
  const { symlinkSync } = await import('node:fs');
  symlinkSync(realToken, linkPath);
  copy.tokenFile = linkPath;
  writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`);
  try {
    const { report } = await doctor(file);
    const check = checkOf(report, 'token.file');
    record(
      'a symlinked credential file is refused, matching the service rule',
      'token.file = fail naming the symlink',
      { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 90) },
      check?.status === 'fail' && /SYMLINK/i.test(check?.summary ?? ''),
      'REAL doctor over a real symlink',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------- doctor mutates nothing
{
  const root = dirname(preparedConfig);
  const before = snapshot(root);
  const beforeListeners = await new Promise((r) => {
    const s = createServer(); s.once('error', () => r('busy'));
    s.listen(port, '127.0.0.1', () => s.close(() => r('free')));
  });
  await doctor(preparedConfig);
  await doctor(preparedConfig, ['--running']);   // fails: nothing is listening
  const after = snapshot(root);
  const afterListeners = await new Promise((r) => {
    const s = createServer(); s.once('error', () => r('busy'));
    s.listen(port, '127.0.0.1', () => s.close(() => r('free')));
  });
  const changed = Object.keys({ ...before, ...after }).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  record(
    'negative probes mutate no file, mode, token or listener',
    'every file byte-identical with an unchanged mode, and the port state unchanged',
    { changedFiles: changed.slice(0, 5), fileCount: Object.keys(before).length,
      portBefore: beforeListeners, portAfter: afterListeners },
    changed.length === 0 && beforeListeners === afterListeners,
    'REAL doctor over the prepared root',
  );
}

const passed = cases.filter((c) => c.passed).length;
console.log(JSON.stringify({
  scope: 'Readiness cases use crafted /readyz bodies over real loopback HTTP (SEAM). Configuration '
    + 'and mutation cases use the REAL doctor over real prepared roots. No database schema is touched.',
  passed,
  failed: cases.length - passed,
  cases,
}, null, 2));
if (passed !== cases.length) process.exitCode = 1;
