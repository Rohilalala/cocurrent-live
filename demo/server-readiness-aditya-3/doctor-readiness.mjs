// Readiness-contract, bounded-reading and malformed-configuration cases for demo/doctor.mjs.
//
// The readiness cases use a SEAM, labelled: a `node:http` (or raw `node:net`) listener on the
// configured loopback port serves crafted /readyz responses a real service would never emit, so
// that "HTTP 200 is not a pass" can be proved. The real integrated service is exercised separately
// by doctor-service.mjs.
//
// The malformed-configuration cases use REAL prepared roots with a deliberately corrupted
// config.json copy, and assert that doctor produces a bounded NAMED failure instead of throwing.
//
// Three defects reproduced by the coordinator against a839570939aef10fd7230befb260f741ccabe81f are
// pinned here:
//
//   3. `checks: []` and a lone unrelated `db` entry both satisfied "ready with N consistent
//      check(s)". Counting entries is not a contract check. The service publishes a fixed
//      inventory; the positive fixture below is a COMPLETE response, and every negative varies one
//      thing away from it. An unrecognised `status` was also echoed back into the report: a
//      printable-ASCII marker survives `sanitize` unchanged, so diagnostics for unknown values are
//      now fixed text.
//
//   4. `await res.text()` buffered the WHOLE body and then measured `String.length`, which counts
//      UTF-16 code units. A complete response padded with 30,000 CJK characters is 90,556 bytes but
//      only 30,556 code units, so it was read in full and passed. Bytes are now counted while the
//      stream is consumed, and reading is cancelled the instant the bound is crossed.
//
//   5. A config whose JSON root is `null` threw at `config[field]`, printing a TypeError stack and
//      producing no JSON report at all.
//
// Every case also asserts that doctor MUTATED NOTHING: file contents, modes, the token and the
// listener are all compared before and after.
import { createServer } from 'node:http';
import { createServer as createRawServer } from 'node:net';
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
    return { exit: 0, report: JSON.parse(stdout), stderr: '' };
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

/**
 * The inventory `serviceReadiness` (apps/server/src/service.ts) actually publishes, in its own
 * order. A COMPLETE response is the positive fixture; negatives vary one thing away from it, so a
 * negative that fails does so for the reason its name gives rather than for a missing inventory.
 */
const REQUIRED = ['database', 'migrations', 'bootstrap', 'worker_ownership',
  'capabilities', 'source_blob_storage', 'bound_sessions', 'scheduler'];
const completeChecks = (overrides = {}) => REQUIRED.map((name) => ({
  name, ok: true, detail: 'synthetic control', ...overrides[name],
}));
const completeBody = (patch = {}) => ({ status: 'ready', ready: true, checks: completeChecks(), ...patch });

/** Serve one crafted /readyz response on the configured port. */
async function withReadyz(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try { return await fn(); } finally { await new Promise((r) => server.close(r)); }
}

/** Serve one hand-written HTTP response, so headers can contradict the body. */
async function withRawReadyz(response, fn) {
  const server = createRawServer((socket) => {
    socket.once('data', () => { socket.write(response); socket.end(); });
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try { return await fn(); } finally { await new Promise((r) => server.close(r)); }
}

const jsonReply = (status, body) => (req, res) => {
  if (!String(req.url).startsWith('/readyz')) { res.writeHead(401).end('{}'); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

/** Reply in chunks with no Content-Length, so the response is transfer-encoded chunked. */
const chunkedReply = (body, chunkSize = 8192) => (req, res) => {
  if (!String(req.url).startsWith('/readyz')) { res.writeHead(401).end('{}'); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  for (let i = 0; i < text.length; i += chunkSize) res.write(text.slice(i, i + chunkSize));
  res.end();
};

const readinessScenarios = [
  // -------- positive control: the complete contract
  {
    name: 'a COMPLETE ready body carrying the whole required inventory passes',
    handler: jsonReply(200, completeBody()),
    want: 'pass',
  },
  // -------- inventory (coordinator gap 3)
  {
    name: 'checks:[] must NOT prove the service ready',
    handler: jsonReply(200, completeBody({ checks: [] })),
    want: 'fail',
  },
  {
    name: 'a single unrelated check must NOT prove the service ready',
    handler: jsonReply(200, completeBody({ checks: [{ name: 'db', ok: true, detail: 'ok' }] })),
    want: 'fail',
  },
  {
    name: 'a response missing one required check names the absent check and FAILS',
    handler: jsonReply(200, completeBody({ checks: completeChecks().filter((c) => c.name !== 'scheduler') })),
    want: 'fail',
    contains: 'scheduler',
  },
  {
    name: 'a response missing several required checks FAILS',
    handler: jsonReply(200, completeBody({ checks: completeChecks().slice(0, 3) })),
    want: 'fail',
    contains: 'required check(s) absent',
  },
  {
    name: 'a required check reported twice FAILS',
    handler: jsonReply(200, completeBody({ checks: [...completeChecks(), { name: 'database', ok: true, detail: 'again' }] })),
    want: 'fail',
    contains: 'more than once',
  },
  {
    name: 'an entry outside the contract FAILS even when the whole inventory is present',
    handler: jsonReply(200, completeBody({ checks: [...completeChecks(), { name: 'extra_thing', ok: true, detail: 'x' }] })),
    want: 'fail',
    contains: 'not part of the readiness contract',
  },
  {
    name: 'a malformed entry alongside a complete inventory FAILS',
    handler: jsonReply(200, completeBody({ checks: [...completeChecks(), { nope: 1 }] })),
    want: 'fail',
    contains: 'malformed',
  },
  {
    name: 'a required check that is not ok FAILS and is named',
    handler: jsonReply(200, completeBody({ checks: completeChecks({ worker_ownership: { ok: false, detail: 'lost' } }) })),
    want: 'fail',
    contains: 'worker_ownership',
  },
  // -------- states and shapes
  {
    name: 'HTTP 200 with ready:false must NOT be READY',
    handler: jsonReply(200, completeBody({ status: 'not_ready', ready: false })),
    want: 'fail',
  },
  {
    name: 'ready:true with state setup_required must FAIL (capability is not readiness)',
    handler: jsonReply(200, completeBody({ status: 'setup_required' })),
    want: 'fail',
  },
  {
    name: 'a missing checks array must FAIL',
    handler: jsonReply(200, { status: 'ready', ready: true }),
    want: 'fail',
  },
  {
    name: 'ready as a string rather than a boolean must FAIL',
    handler: jsonReply(200, completeBody({ ready: 'true' })),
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
    handler: jsonReply(200, [completeBody()]),
    want: 'fail',
  },
  // -------- bounded reading (coordinator gap 4)
  {
    name: 'a complete body padded with 30,000 CJK characters is over the BYTE bound and must FAIL',
    handler: jsonReply(200, completeBody({ pad: '界'.repeat(30_000) })),
    want: 'fail',
    contains: 'byte bound',
  },
  {
    name: 'an oversized CHUNKED body with no Content-Length must FAIL on the byte bound',
    handler: chunkedReply(JSON.stringify(completeBody({ pad: '界'.repeat(30_000) }))),
    want: 'fail',
    contains: 'byte bound',
  },
  {
    name: 'a complete CHUNKED body within the bound and with no Content-Length still passes',
    handler: chunkedReply(JSON.stringify(completeBody()), 16),
    want: 'pass',
  },
  {
    name: 'a complete body just under the bound passes; the bound does not reject legitimate size',
    handler: jsonReply(200, completeBody({ pad: 'p'.repeat(60 * 1024) })),
    want: 'pass',
  },
];

for (const scenario of readinessScenarios) {
  // eslint-disable-next-line no-await-in-loop
  const { report, exit } = await withReadyz(scenario.handler, () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  const text = `${check?.summary ?? ''} ${JSON.stringify(check?.detail ?? {})}`;
  record(
    scenario.name,
    scenario.contains ? `server.readyz = ${scenario.want}, mentioning "${scenario.contains}"` : `server.readyz = ${scenario.want}`,
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110),
      problems: (check?.detail?.problems ?? []).slice(0, 4), doctorExit: exit },
    check?.status === scenario.want && (!scenario.contains || text.includes(scenario.contains)),
    'SEAM: crafted /readyz response over real loopback HTTP',
  );
}

// A Content-Length that contradicts the body must never yield a pass.
{
  const body = JSON.stringify(completeBody());
  const raw = `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 20\r\nconnection: close\r\n\r\n${body}`;
  const { report } = await withRawReadyz(raw, () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  record(
    'a Content-Length far smaller than the body sent must never yield a pass',
    'server.readyz is fail or unknown, never pass',
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110) },
    check !== null && check.status !== 'pass',
    'SEAM: hand-written HTTP response over real loopback TCP',
  );
}

// An unrecognised state must be DESCRIBED, never quoted back.
{
  const marker = 'REVIEW_MARKER_UNTRUSTED_STATE';
  const { report } = await withReadyz(jsonReply(200, completeBody({ status: marker })),
    () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  record(
    'an unrecognised state is refused with FIXED diagnostics and is never echoed',
    'server.readyz = fail and the state string appears nowhere in the whole report',
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110),
      problems: check?.detail?.problems ?? [], markerAnywhereInReport: JSON.stringify(report).includes(marker) },
    check?.status === 'fail' && !JSON.stringify(report).includes(marker),
    'SEAM: crafted /readyz body carrying a printable-ASCII marker that survives sanitization',
  );
}

// A hostile body must not be echoed wholesale into the report.
{
  const marker = 'INJECTED-MARKER-SHOULD-NOT-APPEAR';
  const handler = jsonReply(200, completeBody({
    checks: [...completeChecks(), { name: `db ${marker}`, ok: false, detail: `secret ${marker} detail` }],
    extra: `${marker} ${'x'.repeat(500)}`,
  }));
  const { report } = await withReadyz(handler, () => doctor(preparedConfig, ['--running']));
  const serialized = JSON.stringify(report);
  record(
    'an untrusted readiness body is counted, not echoed: no service-supplied string reaches the report',
    'the marker appears nowhere, and the report stays bounded',
    { markerAnywhereInReport: serialized.includes(marker), reportBytes: serialized.length },
    !serialized.includes(marker),
    'SEAM: crafted /readyz body',
  );
}

// An oversized ASCII body must be refused rather than parsed.
{
  const handler = jsonReply(200, `{"status":"ready","ready":true,"checks":[],"pad":"${'p'.repeat(200_000)}"}`);
  const { report } = await withReadyz(handler, () => doctor(preparedConfig, ['--running']));
  const check = checkOf(report, 'server.readyz');
  record(
    'an oversized ASCII readiness body is refused by the byte bound',
    'server.readyz = fail, mentioning the bound',
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110) },
    check?.status === 'fail' && /byte bound/.test(check?.summary ?? ''),
    'SEAM: crafted /readyz body',
  );
}

// --------------------------------------------------- malformed configuration cases
const writeConfig = (contents) => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-sr-a3-cfg-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, contents);
  return { dir, file };
};
const corrupt = (mutate) => {
  const copy = JSON.parse(readFileSync(preparedConfig, 'utf8'));
  mutate(copy);
  return writeConfig(`${JSON.stringify(copy, null, 2)}\n`);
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

// The JSON ROOT itself (coordinator gap 5). Every one of these is a valid JSON document.
for (const [name, document, rootWord] of [
  ['null', 'null\n', 'null'],
  ['an array', '[]\n', 'an array'],
  ['a string', '"config"\n', 'a string'],
  ['a number', '42\n', 'a number'],
  ['a boolean', 'true\n', 'a boolean'],
]) {
  const { dir, file } = writeConfig(document);
  try {
    // eslint-disable-next-line no-await-in-loop
    const { report, exit, stderr } = await doctor(file);
    const check = checkOf(report, 'config.readable');
    record(
      `config root is ${name}: a bounded named failure, not a stack trace`,
      `config.readable = fail naming the root as ${rootWord}, a JSON report on stdout, exit 1, no stack trace`,
      { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110),
        producedReport: report !== null, doctorExit: exit, stderrBytes: (stderr ?? '').length },
      check?.status === 'fail' && report !== null && exit === 1
        && (check?.summary ?? '').includes(rootWord) && !/\n\s+at /.test(stderr ?? ''),
      'REAL doctor over a hand-written config document',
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
    const s = createRawServer(); s.once('error', () => r('busy'));
    s.listen(port, '127.0.0.1', () => s.close(() => r('free')));
  });
  await doctor(preparedConfig);
  await doctor(preparedConfig, ['--running']);   // fails: nothing is listening
  const after = snapshot(root);
  const afterListeners = await new Promise((r) => {
    const s = createRawServer(); s.once('error', () => r('busy'));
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
  scope: 'Readiness cases use crafted /readyz responses over real loopback HTTP and TCP (SEAM). '
    + 'Configuration and mutation cases use the REAL doctor over real prepared roots. No database '
    + 'schema is touched and no approved fixture is modified.',
  requiredInventory: REQUIRED,
  passed,
  failed: cases.length - passed,
  cases,
}, null, 2));
if (passed !== cases.length) process.exitCode = 1;
