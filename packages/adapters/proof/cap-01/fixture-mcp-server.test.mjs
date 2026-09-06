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
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// CAP01_SERVER lets the suite be pointed at another build of the fixture. It exists so the
// regressions can be checked against the pre-fix server: a test that does not fail on the old
// code is not guarding anything. Normal runs use the sibling file.
const SERVER = process.env.CAP01_SERVER || join(HERE, 'fixture-mcp-server.mjs');
const BASE_RECORDS = join(HERE, 'fixture-records.json');

// Must match the server's declared contract.
const MAX_RECORD_TEXT_BYTES = 65_536;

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
function runServer(recordsPath, frames) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, recordsPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    let stderr = '';
    child.stdout.on('data', (d) => stdoutChunks.push(d));
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      const stdout = Buffer.concat(stdoutChunks);
      const text = stdout.toString('utf8');
      const lines = text.split('\n').filter((l) => l.trim() !== '');
      resolve({ stdout, stdoutBytes: stdout.length, text, lines, stderr, exitCode });
    });
    for (const frame of frames) {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    child.stdin.end();
  });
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
    const toolNames = byId.get(1).result.tools.map((t) => t.name).sort();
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
    assert.deepEqual([...byId.keys()].sort(), [0, 1, 2, 3], 'every request id got a reply');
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
