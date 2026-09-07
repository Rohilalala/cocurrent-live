// Offline regression suite for the CAP-01 proof fixture.
//
// Run: node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs
//
// This suite starts ONLY the fixture subprocess. It never launches a native client, never
// contacts the network, and never reads native credentials. It is not native capability
// evidence; it guards the fixture's own declared contract so that a native run observes a
// server that actually behaves as documented.
//
// Covers the three reviewed defects:
//   C1 unknown / duplicate task IDs must fail instead of returning an unrelated record.
//   C2 oversized mandatory context must be refused whole, never truncated with start authorization.
//   C3 a client that closes stdin must still receive complete, parseable replies.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decideExit, shouldExitNow, EXIT_OK, EXIT_DRAIN_TIMEOUT, EXIT_WRITE_ERROR,
} from './shutdown-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// CAP01_SERVER lets the suite be pointed at another build of the fixture. It exists so the
// regressions can be checked against the pre-fix server: a test that does not fail on the old
// code is not guarding anything. Normal runs use the sibling file.
const SERVER = process.env.CAP01_SERVER || join(HERE, 'fixture-mcp-server.mjs');
const BASE_RECORDS = join(HERE, 'fixture-records.json');

// Must match the server's declared contract.
const MAX_RECORD_TEXT_BYTES = 65_536;
const MAX_REPLY_BYTES = 131_072;

const utf8 = (s) => Buffer.byteLength(s, 'utf8');

let workdir;
before(() => {
  workdir = mkdtempSync(join(tmpdir(), 'cap01-test-'));
});
after(() => {
  rmSync(workdir, { recursive: true, force: true });
});

/**
 * Spawn the fixture, send every frame, close stdin, and collect the result.
 * Closing stdin on every run means each test also exercises the C3 shutdown path.
 */
function runServer(recordsPath, frames, opts = {}) {
  const { env = {}, readDelayMs = 0, rawFrames = null } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, recordsPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    const stdoutChunks = [];
    let stderr = '';
    // stderr is always drained immediately and independently, so the harness itself can never
    // create a stderr blockage that would be mistaken for a stdout drain problem.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });

    const attachStdout = () => {
      child.stdout.on('data', (d) => stdoutChunks.push(d));
      child.stdout.resume();
    };
    if (readDelayMs > 0) {
      child.stdout.pause();
      setTimeout(attachStdout, readDelayMs).unref?.();
    } else {
      attachStdout();
    }

    child.on('error', reject);
    child.on('close', (exitCode) => {
      // Let any final chunks land before classifying.
      setTimeout(() => {
        const stdout = Buffer.concat(stdoutChunks);
        const text = stdout.toString('utf8');
        const lines = text.split('\n').filter((l) => l.trim() !== '');
        resolve({ stdout, stdoutBytes: stdout.length, text, lines, stderr, exitCode });
      }, 150);
    });

    for (const frame of rawFrames ?? frames) {
      child.stdin.write(typeof frame === 'string' ? frame : `${JSON.stringify(frame)}\n`);
    }
    child.stdin.end();
  });
}

/** Parse only the lines that are complete JSON; used where partial output is expected. */
function parseLenient(result) {
  const msgs = [];
  for (const line of result.lines) {
    try { msgs.push(JSON.parse(line)); } catch { /* incomplete frame */ }
  }
  return msgs;
}

const call = (id, name, args) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});
const INIT = {
  jsonrpc: '2.0', id: 0, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
};

/** Parse every stdout line and index responses by id, asserting protocol purity. */
function parseAll(result) {
  const byId = new Map();
  for (const line of result.lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      assert.fail(`stdout carried a non-JSON line (protocol purity violated): ${err.message}\n${line.slice(0, 200)}`);
    }
    assert.equal(msg.jsonrpc, '2.0', 'every reply must be JSON-RPC 2.0');
    byId.set(msg.id, msg);
  }
  return byId;
}

const textOf = (msg) => msg.result.content[0].text;

/** Write a records file whose rendered context text is exactly `targetBytes`, using `fill`. */
async function recordsOfRenderedSize(name, targetBytes, fill) {
  const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));

  // Calibrate: measure the rendered size with a single-byte requirement text.
  const probePath = join(workdir, `${name}-probe.json`);
  base.mandatory.requirements[0].text = 'x';
  writeFileSync(probePath, JSON.stringify(base));
  const probe = await runServer(probePath, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
  const probeMsg = parseAll(probe).get(1);
  assert.equal(probeMsg.result.isError, false, 'calibration probe must succeed');
  const overhead = utf8(textOf(probeMsg)) - 1;

  let remaining = targetBytes - overhead;
  assert.ok(remaining > 0, `target ${targetBytes} is below the fixed overhead ${overhead}`);

  const unit = utf8(fill);
  const padCount = Math.floor(remaining / unit);
  const asciiPad = remaining - padCount * unit;
  base.mandatory.requirements[0].text = fill.repeat(padCount) + 'x'.repeat(asciiPad);

  const path = join(workdir, `${name}.json`);
  writeFileSync(path, JSON.stringify(base));
  return path;
}

// ---------------------------------------------------------------------------

describe('ordinary protocol surface', () => {
  test('initialize, tools/list and a valid call succeed; stdout stays protocol-only', async () => {
    const r = await runServer(BASE_RECORDS, [
      INIT,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      call(2, 'cocurrent_context', { knownBundleHash: null }),
      { jsonrpc: '2.0', id: 3, method: 'ping' },
    ]);
    const byId = parseAll(r);

    assert.equal(byId.get(0).result.protocolVersion, '2025-06-18');
    const toolNames = byId.get(1).result.tools.map((t) => t.name).toSorted();
    assert.deepEqual(toolNames, ['cocurrent_context', 'cocurrent_tasks_inspect']);
    assert.equal(byId.get(2).result.isError, false);
    assert.deepEqual(byId.get(3).result, {});

    // notifications/initialized must not produce a reply.
    assert.equal(r.lines.length, 4, 'exactly four replies for four requests');
    assert.match(r.stderr, /ready on stdio/, 'diagnostics belong on stderr');
  });

  test('advertised bounds match what is enforced', async () => {
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
    const schema = parseAll(r).get(1).result.tools
      .find((t) => t.name === 'cocurrent_tasks_inspect').inputSchema;
    assert.equal(schema.properties.ids.uniqueItems, true);
    assert.equal(schema.properties.ids.minItems, 1);
    assert.equal(schema.properties.ids.maxItems, 64);

    // The advertised maxItems must actually be rejected past the bound.
    const tooMany = Array.from({ length: 65 }, (_, i) => `task.n${i}`);
    const r2 = await runServer(BASE_RECORDS, [call(1, 'cocurrent_tasks_inspect', { ids: tooMany })]);
    const msg = parseAll(r2).get(1);
    assert.equal(msg.result.isError, true);
    assert.match(textOf(msg), /at most 64/);
  });

  test('unknown method, unknown tool and malformed input are rejected', async () => {
    const r = await runServer(BASE_RECORDS, [
      { jsonrpc: '2.0', id: 1, method: 'evil/method' },
      call(2, 'execute_shell', {}),
      call(3, 'cocurrent_context', { knownBundleHash: 12 }),
      call(4, 'cocurrent_context', {}),
    ]);
    const byId = parseAll(r);
    assert.equal(byId.get(1).error.code, -32601);
    assert.equal(byId.get(2).result.isError, true);
    assert.match(textOf(byId.get(2)), /UNKNOWN_OPERATION/);
    assert.equal(byId.get(3).result.isError, true);
    assert.equal(byId.get(4).result.isError, true);
    assert.match(textOf(byId.get(4)), /missing required argument/);
  });

  test('an unparseable frame yields a parse error and does not kill the session', async () => {
    const child = spawn(process.execPath, [SERVER, BASE_RECORDS], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stdin.write('{not json\n');
    child.stdin.write(`${JSON.stringify(call(2, 'cocurrent_context', { knownBundleHash: null }))}\n`);
    child.stdin.end();
    const exitCode = await new Promise((res) => child.on('close', res));
    const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter((l) => l.trim());
    const msgs = lines.map((l) => JSON.parse(l));
    assert.equal(exitCode, 0);
    assert.equal(msgs[0].error.code, -32700, 'parse error reported');
    assert.equal(msgs[1].result.isError, false, 'session survived and served the next request');
  });
});

describe('C1 - task ID selection', () => {
  test('a known id returns that record', async () => {
    const r = await runServer(BASE_RECORDS, [call(1, 'cocurrent_tasks_inspect', { ids: ['task.ui'] })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, false);
    assert.match(textOf(msg), /task: task\.ui/);
  });

  test('an unknown id fails and returns no substitute record', async () => {
    const r = await runServer(BASE_RECORDS, [call(1, 'cocurrent_tasks_inspect', { ids: ['task.missing'] })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true, 'unknown id must not succeed');
    assert.match(textOf(msg), /UNKNOWN_TASK_ID/);
    assert.match(textOf(msg), /task\.missing/);
    assert.doesNotMatch(textOf(msg), /Account email update form/, 'must not leak an unrelated record');
  });

  test('mixed known and unknown ids fail as a whole', async () => {
    const r = await runServer(BASE_RECORDS, [
      call(1, 'cocurrent_tasks_inspect', { ids: ['task.ui', 'task.missing'] }),
    ]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true, 'a partial match must not succeed');
    assert.match(textOf(msg), /UNKNOWN_TASK_ID/);
    assert.doesNotMatch(textOf(msg), /Account email update form/, 'no partial record for the known id');
  });

  test('duplicate ids fail, honouring the advertised uniqueItems', async () => {
    const r = await runServer(BASE_RECORDS, [
      call(1, 'cocurrent_tasks_inspect', { ids: ['task.ui', 'task.ui'] }),
    ]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true);
    assert.match(textOf(msg), /unique/);
  });

  test('an unknown argument is still rejected (preserved control)', async () => {
    const r = await runServer(BASE_RECORDS, [
      call(1, 'cocurrent_context', { knownBundleHash: null, extra: true }),
    ]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true);
    assert.match(textOf(msg), /unknown argument: extra/);
  });

  test('an empty id list is rejected', async () => {
    const r = await runServer(BASE_RECORDS, [call(1, 'cocurrent_tasks_inspect', { ids: [] })]);
    assert.equal(parseAll(r).get(1).result.isError, true);
  });
});

describe('C2 - mandatory context is refused, never truncated', () => {
  test('the normal bundle is complete and carries start authorization', async () => {
    const r = await runServer(BASE_RECORDS, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    const text = textOf(msg);
    assert.equal(msg.result.isError, false);
    for (const section of ['REQUIREMENTS:', 'APPROVED CONTRACTS:', 'GOVERNING CONSTRAINTS:', 'ACCEPTANCE CRITERIA:', 'CHECKS:']) {
      assert.ok(text.includes(section), `complete bundle must include ${section}`);
    }
    assert.match(text, /canStart: true/);
    assert.doesNotMatch(text, /TRUNCATED/, 'no truncation marker may ever appear');
    assert.ok(utf8(text) <= MAX_RECORD_TEXT_BYTES);
  });

  test('exactly at the cap succeeds (ASCII)', async () => {
    const path = await recordsOfRenderedSize('at-cap-ascii', MAX_RECORD_TEXT_BYTES, 'x');
    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, false, 'the boundary value itself must be allowed');
    assert.equal(utf8(textOf(msg)), MAX_RECORD_TEXT_BYTES);
    assert.ok(textOf(msg).includes('ACCEPTANCE CRITERIA:'), 'an at-cap bundle is still complete');
  });

  test('one byte over the cap is refused (ASCII)', async () => {
    const path = await recordsOfRenderedSize('over-cap-ascii', MAX_RECORD_TEXT_BYTES + 1, 'x');
    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true, 'one byte over must refuse');
    assert.match(textOf(msg), /CONTEXT_TOO_LARGE/);
    assert.doesNotMatch(textOf(msg), /canStart: true/, 'a refusal must not carry start authorization');
    assert.doesNotMatch(textOf(msg), /ACCEPTANCE CRITERIA:/, 'a refusal must carry no partial context');
  });

  test('exactly at the cap succeeds (multibyte)', async () => {
    const path = await recordsOfRenderedSize('at-cap-multibyte', MAX_RECORD_TEXT_BYTES, '界');
    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, false);
    assert.equal(utf8(textOf(msg)), MAX_RECORD_TEXT_BYTES, 'the limit is UTF-8 bytes, not characters');
  });

  test('one byte over the cap is refused (multibyte)', async () => {
    // 3 bytes over, the smallest overflow expressible by adding one more multibyte char.
    const path = await recordsOfRenderedSize('over-cap-multibyte', MAX_RECORD_TEXT_BYTES + 3, '界');
    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true);
    assert.match(textOf(msg), /CONTEXT_TOO_LARGE/);
  });

  test('the reviewed reproduction refuses instead of returning 196222 truncated bytes', async () => {
    const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));
    base.mandatory.requirements[0].text = '界'.repeat(70000);
    const path = join(workdir, 'reviewed-repro.json');
    writeFileSync(path, JSON.stringify(base));

    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, true, 'the reviewed case must now be an explicit refusal');
    assert.match(textOf(msg), /CONTEXT_TOO_LARGE/);
    assert.doesNotMatch(textOf(msg), /canStart: true/);
    assert.ok(r.stdoutBytes < 2_000, `refusal must be short, got ${r.stdoutBytes} bytes`);
  });

  test('quotes, backslashes and newlines survive JSON encoding intact', async () => {
    const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));
    const tricky = 'quote " backslash \\ newline \n tab \t unicode 界 emoji \u{1F600} end';
    base.mandatory.requirements[0].text = tricky;
    const path = join(workdir, 'escaped.json');
    writeFileSync(path, JSON.stringify(base));

    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(1);
    assert.equal(msg.result.isError, false);
    // The embedded newline must not have split the single-line JSON-RPC frame.
    assert.equal(r.lines.length, 1, 'an embedded newline must not break framing');
    assert.ok(textOf(msg).includes(tricky.replace('\n', '\n')), 'text round-trips exactly');
  });
});

describe('C3 - a client that closes stdin still gets complete replies', () => {
  test('replies are complete and parseable when stdin closes immediately', async () => {
    // A large-but-valid bundle near the declared cap, so the reply is big enough to expose
    // a premature exit that abandons queued stdout writes.
    const path = await recordsOfRenderedSize('near-cap', MAX_RECORD_TEXT_BYTES - 64, 'x');
    const r = await runServer(path, [
      INIT,
      call(1, 'cocurrent_context', { knownBundleHash: null }),
      call(2, 'cocurrent_tasks_inspect', { ids: ['task.ui'] }),
      call(3, 'cocurrent_tasks_inspect', { ids: ['task.missing'] }),
    ]);

    assert.equal(r.exitCode, 0);
    const byId = parseAll(r); // parseAll fails loudly on any partial line
    assert.deepEqual([...byId.keys()].toSorted(), [0, 1, 2, 3], 'every request id got a reply');
    assert.equal(byId.get(1).result.isError, false);
    assert.ok(utf8(textOf(byId.get(1))) > 60_000, 'the large reply arrived in full');
    assert.equal(byId.get(3).result.isError, true, 'the short refusal also arrived');

    // A reply cut mid-UTF-8 would decode to a replacement character.
    assert.ok(!r.text.includes('�'), 'no reply was cut inside a UTF-8 character');
  });

  test('the short overflow refusal survives immediate stdin close', async () => {
    const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));
    base.mandatory.requirements[0].text = '界'.repeat(70000);
    const path = join(workdir, 'overflow-eof.json');
    writeFileSync(path, JSON.stringify(base));

    const r = await runServer(path, [call(7, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(7);
    assert.equal(r.exitCode, 0);
    assert.equal(msg.id, 7, 'response id matches the request');
    assert.equal(msg.result.isError, true);
  });

  test('the process still exits promptly after draining', async () => {
    const started = Date.now();
    const path = await recordsOfRenderedSize('drain-timing', MAX_RECORD_TEXT_BYTES - 64, 'x');
    const r = await runServer(path, [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    assert.equal(r.exitCode, 0);
    assert.ok(Date.now() - started < 10_000, 'draining must be bounded, not an unbounded wait');
    assert.match(r.stderr, /drained|drain timeout/, 'shutdown path is reported on stderr');
  });
});

// ---------------------------------------------------------------------------
// C2b: every emitted reply is bounded, including error and fallback envelopes.
// ---------------------------------------------------------------------------

describe('C2b - bounded replies and request-id admission', () => {
  test('ordinary numeric and string ids are correlated exactly', async () => {
    const longButLegal = 'r'.repeat(1000); // under the 1024-byte admission bound
    const r = await runServer(BASE_RECORDS, [
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { jsonrpc: '2.0', id: 'req-abc', method: 'ping' },
      { jsonrpc: '2.0', id: longButLegal, method: 'ping' },
    ]);
    const byId = parseAll(r);
    assert.ok(byId.has(7), 'numeric id preserved');
    assert.ok(byId.has('req-abc'), 'string id preserved');
    assert.ok(byId.has(longButLegal), 'a long but admissible id is preserved untruncated');
    assert.equal(byId.get(longButLegal).id.length, 1000, 'an accepted id is never truncated');
  });

  test('the reviewed 140000-character id is refused without echoing it', async () => {
    const hugeId = 'x'.repeat(140_000);
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: hugeId, method: 'ping' }]);

    assert.ok(r.stdoutBytes <= MAX_REPLY_BYTES, `reply must respect the cap, got ${r.stdoutBytes}`);
    assert.ok(r.stdoutBytes < 2_000, `refusal must be short, got ${r.stdoutBytes} bytes`);
    const msgs = parseLenient(r);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].id, null, 'an inadmissible id is answered with null correlation');
    assert.equal(msgs[0].error.code, -32600, 'Invalid Request');
    assert.ok(!r.text.includes('xxxxxxxxxx'), 'the oversized id must not be echoed');
    assert.ok(!r.stderr.includes('xxxxxxxxxx'), 'the oversized id must not be logged either');
  });

  test('an escape-heavy id within the bound round-trips exactly', async () => {
    const heavy = '"\\\n\t界'.repeat(100); // 700 UTF-8 bytes, admissible
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: heavy, method: 'ping' }]);
    const byId = parseAll(r);
    assert.ok(byId.has(heavy), 'escaping must not corrupt correlation');
    assert.ok(r.stdoutBytes <= MAX_REPLY_BYTES);
  });

  test('an escape-heavy id over the bound is refused with null correlation', async () => {
    const heavy = '"\\\n\t界'.repeat(300); // 2100 UTF-8 bytes, over the bound
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: heavy, method: 'ping' }]);
    const msgs = parseLenient(r);
    assert.equal(msgs[0].id, null);
    assert.equal(msgs[0].error.code, -32600);
    assert.ok(r.stdoutBytes <= MAX_REPLY_BYTES);
  });

  test('a non-string non-numeric id is refused before dispatch', async () => {
    const r = await runServer(BASE_RECORDS, [
      { jsonrpc: '2.0', id: { nested: true }, method: 'tools/call', params: { name: 'cocurrent_context', arguments: { knownBundleHash: null } } },
    ]);
    const msgs = parseLenient(r);
    assert.equal(msgs[0].id, null);
    assert.equal(msgs[0].error.code, -32600);
    assert.ok(!r.text.includes('APPROVED CONTRACTS'), 'refused before the tool ever ran');
  });

  test('record text under the text cap whose escaping alone exceeds the reply cap is refused', async () => {
    // Control characters are 1 UTF-8 byte but escape to \u00XX (6 bytes): 60000 -> ~360000.
    const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));
    base.mandatory.requirements[0].text = String.fromCharCode(1).repeat(60_000);
    const path = join(workdir, 'escape-explosion.json');
    writeFileSync(path, JSON.stringify(base));

    const r = await runServer(path, [call(42, 'cocurrent_context', { knownBundleHash: null })]);
    const msg = parseAll(r).get(42);
    assert.ok(r.stdoutBytes <= MAX_REPLY_BYTES, `got ${r.stdoutBytes} bytes`);
    assert.equal(msg.result.isError, true);
    assert.match(textOf(msg), /REPLY_TOO_LARGE/);
    assert.doesNotMatch(textOf(msg), /canStart: true/, 'no start authorization in a refusal');
    assert.doesNotMatch(textOf(msg), /ACCEPTANCE CRITERIA/, 'no partial context in a refusal');
    assert.equal(msg.id, 42, 'an admissible id still correlates on the refusal');
  });

  test('a notification (no id) produces no reply', async () => {
    const r = await runServer(BASE_RECORDS, [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'ping' },
    ]);
    assert.equal(r.lines.length, 1, 'only the ping is answered');
    assert.equal(parseAll(r).get(1).id, 1);
  });
});

// ---------------------------------------------------------------------------
// C3b: a bounded shutdown that abandons output must not report success.
// ---------------------------------------------------------------------------

describe('C3b - shutdown policy decisions (pure, host independent)', () => {
  test('all writes completed is the only success', () => {
    const d = decideExit({ pendingWrites: 0, writeErrors: 0, timedOut: false });
    assert.equal(d.code, EXIT_OK);
    assert.equal(d.ok, true);
    assert.equal(d.diagnostic, null);
  });

  test('timeout with pending writes is a transport failure', () => {
    const d = decideExit({ pendingWrites: 15, writeErrors: 0, timedOut: true, deadlineMs: 2000 });
    assert.equal(d.code, EXIT_DRAIN_TIMEOUT);
    assert.equal(d.ok, false);
    assert.notEqual(d.code, EXIT_OK, 'abandoning output must never report success');
    assert.match(d.diagnostic, /15 write\(s\) still pending/);
  });

  test('a write error is a transport failure even without a timeout', () => {
    const d = decideExit({ pendingWrites: 0, writeErrors: 1, timedOut: false });
    assert.equal(d.code, EXIT_WRITE_ERROR);
    assert.equal(d.ok, false);
  });

  test('timeout with nothing pending is still success', () => {
    const d = decideExit({ pendingWrites: 0, writeErrors: 0, timedOut: true, deadlineMs: 2000 });
    assert.equal(d.code, EXIT_OK);
    assert.equal(d.ok, true);
  });

  test('shouldExitNow waits only while writes are outstanding and no deadline or error', () => {
    assert.equal(shouldExitNow({ pendingWrites: 3, writeErrors: 0, timedOut: false }), false);
    assert.equal(shouldExitNow({ pendingWrites: 3, writeErrors: 0, timedOut: true }), true);
    assert.equal(shouldExitNow({ pendingWrites: 3, writeErrors: 1, timedOut: false }), true);
    assert.equal(shouldExitNow({ pendingWrites: 0, writeErrors: 0, timedOut: false }), true);
  });
});

describe('C3b - shutdown wiring in the real server', () => {
  // 16 large context replies, stdin closed immediately. On a host where the reader stalls long
  // enough to matter, this is the case that previously exited 0 with truncated output.
  const SIXTEEN = Array.from({ length: 16 }, (_, i) =>
    call(i + 1, 'cocurrent_context', { knownBundleHash: null }));

  let bigRecords;
  before(async () => {
    const base = JSON.parse(readFileSync(BASE_RECORDS, 'utf8'));
    base.mandatory.requirements[0].text = 'x'.repeat(60_000);
    bigRecords = join(workdir, 'sixteen.json');
    writeFileSync(bigRecords, JSON.stringify(base));
  });

  test('a reader that resumes before the deadline receives every reply, exit 0', async () => {
    const r = await runServer(bigRecords, SIXTEEN, { readDelayMs: 250 });
    assert.equal(r.exitCode, 0, 'complete delivery must exit 0');
    const byId = parseAll(r); // fails loudly on any partial line
    assert.deepEqual([...byId.keys()].toSorted((a, b) => a - b), SIXTEEN.map((_, i) => i + 1));
    for (const [, msg] of byId) {
      assert.equal(msg.result.isError, false);
      assert.ok(utf8(textOf(msg)) > 59_000, 'each reply carries its complete text');
    }
    assert.ok(!r.text.includes('�'), 'nothing was cut inside a UTF-8 character');
  });

  test('a stalled writer past the deadline terminates nonzero, bounded', async () => {
    // CAP01_FAULT=stall never settles the write callback, so the drain deadline is reached
    // deterministically. This is required because Windows writes large pipe payloads
    // synchronously: a real stalled reader produces zero pending writes on this host, so the
    // timeout branch is otherwise unreachable here. It is failure-only and cannot fake success.
    const started = Date.now();
    const r = await runServer(bigRecords, [SIXTEEN[0]], { env: { CAP01_FAULT: 'stall' } });
    const elapsed = Date.now() - started;

    assert.notEqual(r.exitCode, 0, 'abandoned output must not be reported as success');
    assert.equal(r.exitCode, EXIT_DRAIN_TIMEOUT);
    assert.match(r.stderr, /transport failure/, 'bounded stderr diagnostic');
    assert.match(r.stderr, /still pending/);
    assert.ok(elapsed < 15_000, `termination must stay bounded, took ${elapsed}ms`);
    // Partial output may exist; it is classified as failure by the exit code, and no pretend
    // successful reply is appended.
    assert.ok(!/"result":\{"content"/.test(r.text.split('\n').at(-1) ?? ''),
      'no fabricated trailing reply');
  });

  test('a write error terminates nonzero', async () => {
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
      { env: { CAP01_FAULT: 'error' } });
    assert.equal(r.exitCode, EXIT_WRITE_ERROR);
    assert.match(r.stderr, /stdout write failed/);
    assert.match(r.stderr, /transport failure/);
  });

  test('the fault seam is inert unless explicitly enabled', async () => {
    const r = await runServer(BASE_RECORDS, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    assert.equal(r.exitCode, 0);
    assert.match(r.stderr, /all writes completed/);
  });
});

// ---------------------------------------------------------------------------
// C3c: a REAL consumer disconnect, with no fault injection at all.
//
// Closing the read end makes Node report the same break twice: the write callback gets EPIPE and
// process.stdout separately emits an 'error' event. With no listener that event was fatal, so the
// process died with an unhandled stack and exit 1, bypassing the published exit-4 decision.
// These tests use an actual closed pipe, not the CAP01_FAULT seam.
// ---------------------------------------------------------------------------

describe('C3c - real consumer disconnect', () => {
  /** Spawn the fixture, destroy the read end immediately, and classify how it terminated. */
  function runWithClosedReader(recordsPath, frame, { closeStdin }) {
    return new Promise((resolve) => {
      const env = { ...process.env };
      delete env.CAP01_FAULT; // explicitly NOT the injected seam
      const child = spawn(process.execPath, [SERVER, recordsPath], {
        stdio: ['pipe', 'pipe', 'pipe'], env,
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });

      // Bounded harness that cleans up its own child rather than hanging the suite.
      let settled = false;
      const guard = setTimeout(() => {
        if (!settled) { settled = true; child.kill(); resolve({ exitCode: 'TIMEOUT', stderr, ms: -1 }); }
      }, 10_000);

      const started = Date.now();
      child.stdout.destroy();          // the real disconnect
      child.stdin.on('error', () => {}); // writing to a dying child may EPIPE here too
      child.stdin.write(`${JSON.stringify(frame)}\n`);
      if (closeStdin) child.stdin.end();

      child.on('close', (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve({
          exitCode,
          stderr,
          ms: Date.now() - started,
          unhandled: stderr.includes("Unhandled 'error' event"),
          hasStack: /\n\s+at /.test(stderr),
          signalCount: (stderr.match(/failure signal\(s\)/g) || []).length,
        });
      });
    });
  }

  const PING = { jsonrpc: '2.0', id: 1, method: 'ping' };

  for (const closeStdin of [false, true]) {
    test(`a closed reader with stdin ${closeStdin ? 'closed' : 'open'} exits 4 through the controlled path`, async () => {
      const r = await runWithClosedReader(BASE_RECORDS, PING, { closeStdin });

      assert.equal(r.exitCode, EXIT_WRITE_ERROR, 'must use the published transport-failure code');
      assert.equal(r.unhandled, false, "no unhandled 'error' event");
      assert.equal(r.hasStack, false, 'no stack trace on a handled transport failure');
      assert.match(r.stderr, /transport failure/, 'bounded reason on stderr');
      assert.match(r.stderr, /stdout is unusable/);
      assert.equal(r.signalCount, 1,
        'the callback and the error event describe one failure and must not be double counted');
      assert.ok(r.ms < 2_000,
        `a dead channel must not wait for the drain deadline, took ${r.ms}ms`);
    });
  }

  test('a healthy reader is unaffected and still exits 0', async () => {
    const r = await runServer(BASE_RECORDS, [PING]);
    assert.equal(r.exitCode, 0);
    assert.equal(parseAll(r).get(1).id, 1, 'the reply still arrives normally');
    assert.doesNotMatch(r.stderr, /transport failure/);
  });

  test('no protocol reply is fabricated after output fails', async () => {
    const r = await runWithClosedReader(BASE_RECORDS, PING, { closeStdin: true });
    assert.doesNotMatch(r.stderr, /"jsonrpc"/, 'protocol bytes never appear on stderr');
  });
});

// ---------------------------------------------------------------------------
// Portable setup: the checklist must survive paths containing spaces.
// ---------------------------------------------------------------------------

describe('portable run setup', () => {
  test('fixture and config generation work under a path containing spaces', async () => {
    const spaced = join(workdir, 'cocurrent live', 'work dir');
    mkdirSync(spaced, { recursive: true });

    const gen = (script, args) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [join(HERE, script), ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => resolve({ code, err }));
    });

    const recordsDir = join(spaced, 'records');
    const madeFixtures = await gen('make-run-fixture.mjs', [recordsDir]);
    assert.equal(madeFixtures.code, 0, `make-run-fixture failed: ${madeFixtures.err}`);
    for (const f of ['valid.json', 'canstart-false.json', 'oversized.json', 'markers.txt']) {
      assert.ok(existsSync(join(recordsDir, f)), `${f} generated`);
    }

    const cfg = join(spaced, 'cfg valid.json');
    const madeCfg = await gen('make-run-config.mjs', [join(recordsDir, 'valid.json'), cfg]);
    assert.equal(madeCfg.code, 0, `make-run-config failed: ${madeCfg.err}`);

    const parsed = JSON.parse(readFileSync(cfg, 'utf8'));
    const args = parsed.mcpServers.cocurrent_cap01.args;
    assert.equal(args.length, 2);
    for (const p of args) assert.ok(existsSync(p), `config arg resolves despite spaces: ${p}`);

    // And the server actually serves from that spaced path.
    const r = await runServer(join(recordsDir, 'valid.json'),
      [call(1, 'cocurrent_context', { knownBundleHash: null })]);
    assert.equal(parseAll(r).get(1).result.isError, false);
  });

  test('the disconnected config is generated and points at no server', async () => {
    const spaced = join(workdir, 'cocurrent live', 'broken dir');
    mkdirSync(spaced, { recursive: true });
    const cfg = join(spaced, 'cfg-disconnected.json');
    const p = spawn(process.execPath,
      [join(HERE, 'make-run-config.mjs'), BASE_RECORDS, cfg, '--broken'],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    const code = await new Promise((res) => p.on('close', res));
    assert.equal(code, 0);
    const parsed = JSON.parse(readFileSync(cfg, 'utf8'));
    assert.ok(!existsSync(parsed.mcpServers.cocurrent_cap01.args[0]), 'points at a missing server');
  });
});
