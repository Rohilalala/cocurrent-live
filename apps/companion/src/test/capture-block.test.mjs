// Whether the latest capture reached the server, reported on the heartbeat as `captureBlocked`
// (a reason code only). The state machine, its pin to the wire enum, and the real heartbeat body a
// companion sends over a fixture worktree whose capture is refused and then recovers.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { UNSUPPORTED_REASONS } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture } from '../../proof/lib/fixture.mjs';
import { COMPANION_REASONS, createCaptureBlock } from '../capture-block.mjs';
import { CAPTURE_UNDETERMINED, captureDigest } from '../../../../packages/contracts/dist/capture.js';
import { oversized, runCompanion } from '../companion.mjs';
import { openTransportStore } from '../store.mjs';
import { createTransport, verdict } from '../transport.mjs';

const ineligible = (...unsupported) => Object.assign(new Error('capture is not eligible'), {
  code: 'overlay_ineligible', unsupported, refusals: [],
});
const undetermined = () => Object.assign(new Error('capture is not eligible'), {
  code: 'overlay_incomplete', unsupported: [], refusals: [{ path: 'src/a.ts', reason: 'permission_denied' }],
});
const failure = (code) => Object.assign(new Error(code), { code });

test('a refused capture blocks; only an accepted later capture or an unchanged one clears it', () => {
  const block = createCaptureBlock();
  assert.equal(block.reason, null);

  block.captured(4);
  block.refused(ineligible({ path: '.mcp.json', reason: 'credential_content', signature: 'github' }));
  assert.equal(block.reason, 'credential_content');
  block.accepted(4); // an upload of the capture BEFORE the block does not clear it
  assert.equal(block.reason, 'credential_content');

  // Undetermined state (refusals only) and unrelated errors neither block nor clear.
  block.refused(Object.assign(new Error('x'), { code: 'overlay_incomplete', unsupported: [], refusals: [{}] }));
  block.refused(new Error('watcher'));
  assert.equal(block.reason, 'credential_content');

  block.captured(5);
  assert.equal(block.reason, 'credential_content', 'a local capture alone is not on the server');
  block.accepted(5);
  assert.equal(block.reason, null);

  block.captured(6);
  block.serverRefused('blob_refused');
  assert.equal(block.reason, 'blob_refused');
  block.accepted(6);
  assert.equal(block.reason, 'blob_refused', 'the refused upload never cleared it');
  block.unchanged();
  assert.equal(block.reason, null, 'saved source equal to the last accepted manifest is current');
});

test('an older re-sent manifest accepted after a newer capture does not clear the block', () => {
  const block = createCaptureBlock();
  block.refused(ineligible({ path: 'x', reason: 'binary' }));
  block.captured(7);
  block.accepted(6); // a manifest prepared before the block, re-sent by reconciliation
  assert.equal(block.reason, 'binary');
  block.accepted(7);
  assert.equal(block.reason, null);
});

test('a new block forgets a pending clear; a good unchanged capture restarts the undetermined count', () => {
  const block = createCaptureBlock();
  block.refused(ineligible({ path: 'x', reason: 'binary' }));
  block.captured(7);
  block.refused(ineligible({ path: 'x', reason: 'symlink' }));
  block.accepted(7); // the upload of the capture made between the two blocks
  assert.equal(block.reason, 'symlink');

  const again = createCaptureBlock();
  again.refused(undetermined());
  again.unchanged();
  again.refused(undetermined());
  assert.equal(again.reason, null, 'not two undetermined captures in a row');
});

test('definitive failures block at once; an undetermined capture blocks only on the second in a row', () => {
  for (const code of ['baseline_mismatch', 'overlay_cap_exceeded']) {
    const block = createCaptureBlock();
    block.refused(failure(code));
    assert.equal(block.reason, code);
  }
  const server = createCaptureBlock();
  server.serverRefused('snapshot_refused');
  assert.equal(server.reason, 'snapshot_refused');

  const block = createCaptureBlock();
  block.refused(undetermined());
  assert.equal(block.reason, null, 'one undetermined capture may be a file mid-save');
  block.captured(3); // a good capture in between starts the count again
  block.refused(undetermined());
  assert.equal(block.reason, null);
  block.refused(undetermined());
  assert.equal(block.reason, 'overlay_incomplete');
  // Errors that say nothing about the source (watcher, publish, coherence) never block or clear.
  for (const code of ['capture_incoherent', 'publish_failed', undefined]) block.refused(failure(code));
  assert.equal(block.reason, 'overlay_incomplete');
});

const bytes = (m) => Buffer.byteLength(JSON.stringify(m));

test('a manifest is too large by its UTF-8 bytes, strictly over the server limit', () => {
  const { maxManifestBytes } = JSON.parse(readFileSync(new URL('../../../../specs/transport-limits.json', import.meta.url), 'utf8'));
  const exact = { files: [], pad: '' };
  exact.pad = 'x'.repeat(maxManifestBytes - bytes(exact));
  assert.equal(bytes(exact), maxManifestBytes);
  assert.equal(oversized(exact), false, 'exactly the limit is what the server still reads');
  assert.equal(oversized({ ...exact, pad: `${exact.pad}x` }), true);
  // Non-ASCII paths: under the limit in UTF-16 units, over it in bytes.
  const files = [];
  const wide = { files };
  for (let i = 0; bytes(wide) <= maxManifestBytes; i += 1) {
    files.push({ path: `docs/${'ü'.repeat(200)}-${String(i)}.md`, operation: 'delete', sha256: null, size: 0, mode: '100644' });
  }
  assert.ok(JSON.stringify(wide).length <= maxManifestBytes, 'the fixture is under the limit in UTF-16 units');
  assert.equal(oversized(wide), true);
});

test('the wire enum, the companion reasons and the database CHECK agree', () => {
  const schema = JSON.parse(readFileSync(new URL('../../../../specs/protocol.schema.json', import.meta.url), 'utf8'));
  const wire = schema.$defs.CaptureBlockedReason.enum;
  // not_delivered is the server's display value for the delivered check; no companion sends it.
  assert.deepEqual(wire.toSorted(), [...UNSUPPORTED_REASONS, ...COMPANION_REASONS, 'not_delivered'].toSorted());
  const sql = readFileSync(new URL('../../../server/migrations/0020_capture_blocked.sql', import.meta.url), 'utf8');
  const column = /ADD COLUMN capture_blocked TEXT\s+CHECK \(capture_blocked IN \(([^)]*)\)/.exec(sql)?.[1] ?? '';
  const checked = [...column.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(checked.toSorted(), wire.toSorted());
  for (const reason of UNSUPPORTED_REASONS) {
    const block = createCaptureBlock();
    block.refused(ineligible({ path: 'a/b/c.bin', reason }));
    assert.equal(block.reason, reason);
  }
});

// ---- the real heartbeat body ---------------------------------------------------------------

const fixtures = [];
const stateDirs = [];
after(() => {
  for (const f of fixtures) destroyFixture(f);
  for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
});

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** A token-shaped value built at run time; no token literal is committed. */
const token = () => `ghp_${[...createHash('sha512').update('capture-block').digest()]
  .map((b) => ALNUM[b % ALNUM.length]).join('').slice(0, 36)}`;

async function waitFor(predicate, label) {
  const deadline = Date.now() + 12_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const reply = (data) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });
const invalid = () => new Response(JSON.stringify({
  ok: false, error: { code: 'INVALID_INPUT', message: 'refused', details: ['/captureBlocked: must NOT have additional properties'] },
}), { status: 400 });

const finishedAnswer = () => new Response(JSON.stringify({
  ok: false, error: { code: 'CONFLICT', message: 'ended', details: ['PARTICIPANT_FINISHED'] },
}), { status: 409 });

const PT = 'pt.00000000-0000-4000-8000-000000000001';

/** A stand-in server: answers every companion route and records the heartbeat bodies. */
function fakeServer(fixture, { refuseBlobs = false, refuseSnapshots = false, oldServer = false, uploads = null, hold = null, down = null, sticky = false, beforeUpload = null, brokenAnswers = 0, storedOrder = 0, sessionId = PT, gate = null } = {}) {
  // What the real server keeps of a heartbeat's capture fields: a number not greater than the
  // stored one changes nothing. `admissions` records the head held when each manifest arrived.
  const stored = { order: storedOrder, head: null };
  const admissions = [];
  const requests = [];
  // Statuses returned once each, in order: `blob`, `snapshot`, `latest`, `beat`. A number is the
  // server's own answer, in its envelope (0 = no answer); {foreign} is a page from something in
  // between; 'lost', heartbeats only = applied, but the answer never arrives.
  const fail = { blob: [], snapshot: [], latest: [], beat: [] };
  // Set `on`: the participant finished or left, and the server says so.
  const gone = { on: false };
  const beatTimes = [];
  const failing = (kind) => {
    if (fail[kind].length === 0) return null;
    const status = fail[kind].shift();
    if (status === 0) throw new TypeError('fetch failed');
    // ponytail: {foreign: 200} stands for a captive portal.
    if (status.foreign) return new Response('<html>blocked</html>', { status: status.foreign });
    return new Response(JSON.stringify({ ok: false, error: { code: 'REFUSED', message: 'no', details: [] } }), { status });
  };
  const beats = [];
  // The sequence of every manifest upload that reached the server, answered or not.
  const posted = [];
  let pinReads = 0;
  let sequence = 0;
  // A block the server recorded itself (blob_refused, snapshot_refused): an admission clears it.
  // `digest`, when set, is the snapshotDigest the server claims whatever it admitted.
  const held = { block: null, digest: undefined };
  let last = null;
  let broken = brokenAnswers;
  const fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.replace('/pilot/v1', '');
    requests.push({ route, body: init.body });
    // A test may hold a request on the way (it ends with the request's own timeout), or answer it.
    const early = await gate?.(route, init);
    if (early) return early;
    if (route.endsWith('/snapshots/latest')) {
      pinReads += 1;
      const failed = failing('latest');
      if (failed) return failed;
      return reply({
        sessionId, participantState: 'active', epochId: 'epoch.demo',
        baseCommit: fixture.baseCommit, specRevision: 1, intentSpecRevision: 1, intentRevision: 1,
        sequence,
      });
    }
    if (route === '/participants/heartbeat') {
      beats.push(init.body);
      beatTimes.push(Date.now());
      if (gone.on) return finishedAnswer();
      const atArrival = held.digest !== undefined ? held.digest : last && captureDigest(last);
      await hold?.(); // a slow answer keeps this heartbeat in flight
      // A server without the field refuses it as an unknown property.
      if (oldServer && JSON.parse(init.body).captureBlocked !== undefined) return invalid();
      const lost = fail.beat[0] === 'lost' && fail.beat.shift();
      const failed = lost ? null : failing('beat');
      if (failed) return failed;
      const { captureOrder, captureHead = null } = JSON.parse(init.body);
      const ignored = captureOrder !== undefined && captureOrder <= stored.order;
      if (!ignored) {
        stored.head = captureHead;
        stored.order = captureOrder ?? stored.order;
      }
      if (lost) throw new TypeError('fetch failed');
      const announced = String(init.headers['cocurrent-features'] ?? '').includes('capture-order');
      return reply({
        ...(announced && stored.order > 0 && { captureOrder: stored.order }),
        ...(announced && ignored && { captureIgnored: true }),
        observedAt: new Date().toISOString(),
        ...(held.block && { captureBlocked: held.block }),
        snapshotDigest: atArrival,
      });
    }
    // A server that is down (5xx) or unreachable for uploads: nothing is refused.
    if (route.endsWith('/snapshots')) posted.push(JSON.parse(init.body).sequence);
    if (route.includes('/blobs/') || route.endsWith('/snapshots')) await beforeUpload?.(route, init);
    if (uploads === 'network' && (route.includes('/blobs/') || route.endsWith('/snapshots'))) {
      throw new TypeError('fetch failed');
    }
    if ((uploads === 503 && route.includes('/blobs/')) || ((uploads === 503 || uploads === 'snapshot503' || down?.()) && route.endsWith('/snapshots'))) {
      return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'down' } }), { status: 503 });
    }
    if (route.includes('/blobs/')) {
      const failed = failing('blob');
      if (failed) return failed;
      if (!refuseBlobs) return reply({ stored: 'written' });
      const { status = 400, reason = 'BLOB_CREDENTIAL_REFUSED' } = refuseBlobs === true ? {} : refuseBlobs;
      const refusal = { code: 'INVALID_INPUT', message: 'refused', details: reason ? [reason] : [] };
      return new Response(JSON.stringify({ ok: false, error: refusal }), { status });
    }
    if (route.endsWith('/snapshots')) {
      const failed = failing('snapshot');
      if (failed) return failed;
      if (refuseSnapshots) {
        const { status = 400, reason = 'SNAPSHOT_PATH_REFUSED' } = refuseSnapshots === true ? {} : refuseSnapshots;
        return new Response(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'refused', details: reason ? [reason] : [] } }), { status });
      }
      const manifest = JSON.parse(init.body);
      sequence = manifest.sequence;
      last = manifest;
      admissions.push({ digest: captureDigest(manifest), head: stored.head });
      if (!sticky) held.block = null;
      if (broken > 0) { broken -= 1; return reply(undefined); }
      return reply({ status: 'accepted', sequence, manifestHash: manifest.manifestHash, replayed: false });
    }
    if (route.includes('/events')) {
      return reply({ items: [], nextCursor: 0, hasMore: false, resetRequired: false, headSequence: 0 });
    }
    return reply({ throughSeq: 0 });
  };
  return { beats, beatTimes, gone, posted, fetchImpl, stored, admissions, requests, fail, accepted: () => sequence, held, pinReads: () => pinReads, last: () => last };
}

test('the heartbeat names only the reason code, never the path or the value, and clears on recovery', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const root = fixture.worktrees.a;
  const secret = token();
  writeFileSync(path.join(root, '.mcp.json'), `{ "env": { "GITHUB_TOKEN": "${secret}" } }\n`);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const server = fakeServer(fixture);

  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: root, stateDir, heartbeatMs: 40, pollMs: 40, fetchImpl: server.fetchImpl,
  });
  try {
    await waitFor(() => server.beats.some((b) => JSON.parse(b).captureBlocked), 'a blocked heartbeat');
    const blocked = server.beats.find((b) => JSON.parse(b).captureBlocked);
    assert.equal(JSON.parse(blocked).captureBlocked, 'credential_content');
    for (const body of server.beats) {
      assert.ok(!body.includes('.mcp.json') && !body.includes('mcp') && !body.includes(secret.slice(4)), body);
      assert.ok(!body.includes('github') && !body.includes(root), body);
    }
    assert.equal(server.accepted(), 0, 'nothing was uploaded while blocked');

    writeFileSync(path.join(root, '.mcp.json'), '{ "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } }\n');
    await waitFor(() => server.accepted() > 0, 'the next good capture is accepted');
    const seen = server.beats.length;
    await waitFor(() => server.beats.length > seen + 1, 'heartbeats after recovery');
    assert.equal(JSON.parse(server.beats.at(-1)).captureBlocked, undefined);
  } finally {
    await companion.stop();
  }
});

test('a blob the server refuses blocks the capture as blob_refused', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const root = fixture.worktrees.a;
  writeFileSync(path.join(root, 'src/ordinary.ts'), 'export const ordinary = 1;\n');
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const server = fakeServer(fixture, { refuseBlobs: true });
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: root, stateDir, heartbeatMs: 40, pollMs: 40, fetchImpl: server.fetchImpl,
  });
  try {
    await waitFor(() => server.beats.some((b) => JSON.parse(b).captureBlocked), 'a blocked heartbeat');
    assert.equal(JSON.parse(server.beats.at(-1)).captureBlocked, 'blob_refused');
    assert.ok(server.beats.every((b) => !b.includes('ordinary')));
  } finally {
    await companion.stop();
  }
});

const git = (root, args) => execFileSync('git', ['-C', root, '-c', 'user.name=f', '-c', 'user.email=f@x.invalid', ...args]);

/** A companion over a fresh fixture worktree with one accepted capture, and a recorder of log lines. */
async function started(options = {}, prepare = () => {}) {
  const fixture = createFixture();
  fixtures.push(fixture);
  const root = fixture.worktrees.a;
  writeFileSync(path.join(root, 'src/ordinary.ts'), 'export const ordinary = 1;\n');
  prepare(root);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const server = fakeServer(fixture, options);
  const logs = [];
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: root, stateDir, heartbeatMs: options.heartbeatMs ?? 40, pollMs: options.pollMs ?? 40, fetchImpl: server.fetchImpl,
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const blockedAs = () => JSON.parse(server.beats.at(-1) ?? '{}').captureBlocked;
  return { root, stateDir, fixture, server, logs, companion, blockedAs };
}

test('a snapshot the server refuses (4xx) blocks as snapshot_refused', async () => {
  const c = await started({ refuseSnapshots: true });
  try {
    await waitFor(() => c.blockedAs() === 'snapshot_refused', 'snapshot_refused');
  } finally { await c.companion.stop(); }
});

test('persistent capture failures block: baseline moved, overlay too large, unreadable file twice', async () => {
  for (const [expected, apply] of [
    ['baseline_mismatch', (root) => { git(root, ['checkout', '-q', '--orphan', 'elsewhere']); git(root, ['commit', '-q', '--allow-empty', '-m', 'o']); writeFileSync(path.join(root, 'src/touch.ts'), '1\n'); }],
    ['overlay_cap_exceeded', (root) => { for (let i = 0; i < 21; i += 1) writeFileSync(path.join(root, `big${String(i)}.txt`), 'a'.repeat(1024 * 1024 - 1)); }],
    ['overlay_incomplete', async (root, c) => {
      writeFileSync(path.join(root, 'src/locked.ts'), 'x\n', { mode: 0o000 });
      // The watcher reports no event for a file it cannot read; an ordinary save triggers capture.
      writeFileSync(path.join(root, 'src/first.ts'), 'x\n');
      await waitFor(() => c.logs.some((l) => l.code === 'overlay_incomplete'), 'the first undetermined capture');
      assert.equal(c.blockedAs(), undefined, 'one undetermined capture does not block');
      writeFileSync(path.join(root, 'src/second.ts'), 'y\n'); // the next capture, still unreadable
    }],
  ]) {
    const c = await started();
    try {
      await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
      assert.equal(c.blockedAs(), undefined);
      await apply(c.root, c);
      await waitFor(() => c.blockedAs() === expected, expected);
      assert.ok(c.server.beats.every((b) => !b.includes('src/') && !b.includes('.txt')), expected);
    } finally {
      await c.companion.stop();
      try { chmodSync(path.join(c.root, 'src/locked.ts'), 0o644); } catch { /* not that case */ }
    }
  }
});

test('an old server refusing the field: the refusal is logged as a code and the field is never dropped', async () => {
  const c = await started({ oldServer: true }, (root) => writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2])));
  try {
    await waitFor(() => c.logs.filter((l) => l.event === 'heartbeat_refused').length >= 3, 'refusals logged');
    const refusals = c.logs.filter((l) => l.event === 'heartbeat_refused');
    assert.deepEqual(refusals[0], { event: 'heartbeat_refused', status: 400, code: 'INVALID_INPUT' });
    // The first heartbeat precedes the start-up capture; every one after the block carries it.
    assert.ok(c.server.beats.slice(1).every((b) => JSON.parse(b).captureBlocked === 'binary'), 'never sent without the field');
  } finally { await c.companion.stop(); }
});

for (const status of [401, 400]) {
  test(`a heartbeat refused with ${String(status)} waits for the next period, which then delivers the save`, async () => {
    const c = await started({ heartbeatMs: 8_000, pollMs: 60_000 });
    try {
      await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
      const accepted = c.server.accepted();
      c.server.fail.beat.push(...Array(50).fill(status));
      writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
      // The save is announced, then asked about again before its upload; both are refused.
      await waitFor(() => c.logs.some((l) => l.event === 'snapshot_pending'), 'the upload is held back');
      const refused = c.server.beats.length;
      await new Promise((r) => setTimeout(r, 3_000));
      assert.equal(c.server.beats.length - refused, 0, 'heartbeats repeated after a refusal');
      assert.equal(c.server.accepted(), accepted, 'nothing uploaded');
      c.server.fail.beat.length = 0;
      await waitFor(() => c.server.accepted() > accepted, 'the next period delivers the head, then the upload');
      assert.equal(c.server.admissions.at(-1).head, c.server.admissions.at(-1).digest);
    } finally { await c.companion.stop(); }
  });
}

test('a restarted companion is undetermined until its start-up capture, then carries the block', async () => {
  const c = await started({}, (root) => writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2])));
  try {
    await waitFor(() => c.blockedAs() === 'binary', 'blocked');
  } finally { await c.companion.stop(); }
  const again = fakeServer(c.fixture);
  const restarted = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: c.root, stateDir: c.stateDir, heartbeatMs: 40, pollMs: 40, fetchImpl: again.fetchImpl,
  });
  try {
    await waitFor(() => again.beats.length >= 2, 'heartbeats after restart');
    assert.equal(JSON.parse(again.beats[0]).captureHead, CAPTURE_UNDETERMINED);
    // The number carries on from the last run, so the first heartbeat is not ignored.
    assert.ok(JSON.parse(again.beats[0]).captureOrder > JSON.parse(c.server.beats.at(-1)).captureOrder);
    for (const b of again.beats.slice(1)) assert.equal(JSON.parse(b).captureBlocked, 'binary');
  } finally { await restarted.stop(); }
});

test('a server that is down or unreachable never sets the block (no flapping)', async () => {
  for (const uploads of [503, 'snapshot503', 'network']) {
    const c = await started({ uploads });
    try {
      await waitFor(() => c.logs.some((l) => l.event === 'snapshot_prepared') && c.server.beats.length > 5, `${uploads}: retries`);
      assert.ok(c.server.beats.every((b) => JSON.parse(b).captureBlocked === undefined), String(uploads));
    } finally { await c.companion.stop(); }
  }
});

test('a block and its clearing reach the server at once, not on the next periodic heartbeat', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'an immediate blocked heartbeat');
    rmSync(path.join(c.root, 'bin.dat'));
    // Back to the last accepted source: an unchanged capture, which clears the block at once.
    await waitFor(() => c.blockedAs() === undefined, 'an immediate cleared heartbeat');
  } finally { await c.companion.stop(); }
});

test('a change while a heartbeat is in flight is sent right after it, not on the next period', async () => {
  let release = null;
  let armed = false;
  const hold = () => (!armed || release !== null ? Promise.resolve() : new Promise((r) => { release = r; }));
  const c = await started({ heartbeatMs: 4_000, hold });
  try {
    await waitFor(() => c.server.accepted() > 0, 'started');
    await new Promise((r) => setTimeout(r, 300));
    armed = true;
    // A periodic heartbeat, not tied to any capture, is left in flight.
    await waitFor(() => release !== null, 'a heartbeat is in flight');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.logs.some((l) => l.event === 'capture_error'), 'the block is set');
    const released = Date.now();
    release();
    await waitFor(() => c.blockedAs() === 'binary', 'a heartbeat right after the one in flight');
    assert.ok(Date.now() - released < 2_000);
  } finally { release?.(); await c.companion.stop(); }
});

test('a block still standing when an older upload is admitted is restated at once', async () => {
  let isDown = false;
  const c = await started({ heartbeatMs: 60_000, down: () => isDown });
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    isDown = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.logs.filter((l) => l.event === 'snapshot_prepared').length >= 2, 'the upload is pending (5xx)');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'the block reached the server');
    const before = c.server.beats.length;
    const accepted = c.server.accepted();
    isDown = false; // the pending upload is re-sent and admitted, which clears server-held blocks
    await waitFor(() => c.server.accepted() > accepted, 'the pending upload is admitted');
    await waitFor(() => c.server.beats.length > before, 'a heartbeat right after the admission');
    assert.equal(c.blockedAs(), 'binary');
  } finally { await c.companion.stop(); }
});

test('a block the server holds and the companion does not: logged once, and the current state is sent again', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    const accepted = c.server.accepted();
    c.server.held.block = 'blob_refused'; // recorded for an upload whose edit was since undone
    await waitFor(() => c.server.accepted() > accepted, 'the unchanged source is sent again');
    assert.equal(c.server.held.block, null);
    const seen = c.server.beats.length;
    await waitFor(() => c.server.beats.length > seen + 3, 'later heartbeats');
    const lines = c.logs.filter((l) => l.event === 'server_block');
    assert.deepEqual(lines, [{
      event: 'server_block', captureBlocked: 'blob_refused',
      message: 'the server refused an earlier upload; save any change to send a fresh capture',
    }]);
    assert.ok(c.server.beats.every((b) => JSON.parse(b).captureBlocked === undefined));
    // Only that one capture is sent regardless: a later save of the same source is not.
    const resent = c.server.accepted();
    const unchanged = c.companion.state().counters.unchanged;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 1;\n');
    await waitFor(() => c.companion.state().counters.unchanged > unchanged, 'an unchanged capture');
    assert.equal(c.server.accepted(), resent);
  } finally { await c.companion.stop(); }
});

test('a server block that does not clear is sent for once, not on every heartbeat', async () => {
  const c = await started({ sticky: true });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    const accepted = c.server.accepted();
    c.server.held.block = 'snapshot_refused';
    await waitFor(() => c.server.accepted() > accepted, 'the current state is sent again');
    const resent = c.server.accepted();
    const seen = c.server.beats.length;
    await waitFor(() => c.server.beats.length > seen + 5, 'later heartbeats');
    assert.equal(c.server.accepted(), resent, 'sent once');
    assert.equal(c.logs.filter((l) => l.event === 'server_block').length, 1);
  } finally { await c.companion.stop(); }
});

test('a block the companion reports itself is never taken for a server-held one', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'blocked');
    c.server.held.block = 'binary'; // the server answers with the block this companion reported
    const seen = c.server.beats.length;
    await waitFor(() => c.server.beats.length > seen + 5, 'later heartbeats');
    assert.deepEqual(c.logs.filter((l) => l.event === 'server_block'), []);
  } finally { await c.companion.stop(); }
});

test('a second server-held block is sent for again once the first has cleared', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    for (const round of [1, 2]) {
      const accepted = c.server.accepted();
      c.server.held.block = 'blob_refused';
      await waitFor(() => c.server.accepted() > accepted, `round ${String(round)}: the current state is sent again`);
      const seen = c.server.beats.length;
      await waitFor(() => c.server.beats.length > seen + 2, 'heartbeats answered without the block');
    }
    assert.equal(c.logs.filter((l) => l.event === 'server_block').length, 2);
  } finally { await c.companion.stop(); }
});

test('a newer capture supersedes an older pending manifest: it is never sent again, and the newest is', async () => {
  let isDown = false;
  const c = await started({ down: () => isDown });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    const first = c.server.accepted();
    const prepared = () => c.logs.filter((l) => l.event === 'snapshot_prepared');
    isDown = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => prepared().length >= 2, 'the upload is pending (5xx)');
    const older = prepared().at(-1).sequence;
    // Back to the accepted source: still sent, since the superseded upload may have been admitted unseen.
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 1;\n');
    await waitFor(() => prepared().length >= 3, 'the newest capture is prepared');
    const newest = prepared().at(-1).sequence;
    assert.ok(newest > older && older > first);
    const mark = c.server.posted.length;
    isDown = false;
    await waitFor(() => c.server.accepted() === newest, 'the newest capture is accepted');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(c.server.posted.slice(mark).filter((n) => n === older), []);
    assert.ok(c.logs.some((l) => l.event === 'snapshot_superseded' && l.superseded === 1));
  } finally { await c.companion.stop(); }
});

test('a store left with several pending manifests sends only the newest', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), { roomId: 'ws.room', sessionId: PT });
  for (let i = 0; i < 2; i += 1) {
    const sequence = store.reserve(0);
    store.prepare(sequence, {
      protocolVersion: '0.2.0', projectId: 'ws.room', sessionId: PT, epochId: 'epoch.demo',
      baseCommit: fixture.baseCommit, sequence, specRevision: 1, intentRevision: 1, files: [], manifestHash: `h${String(sequence)}`,
    });
  }
  store.close();
  // The start-up capture is refused (a binary file), so no newer capture supersedes the older one.
  writeFileSync(path.join(fixture.worktrees.a, 'bin.dat'), Buffer.from([0, 1, 2]));
  const server = fakeServer(fixture);
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: fixture.worktrees.a, stateDir, heartbeatMs: 40, pollMs: 40, fetchImpl: server.fetchImpl,
  });
  try {
    await waitFor(() => server.posted.includes(2), 'the newest is sent');
    await waitFor(() => JSON.parse(server.beats.at(-1) ?? '{}').captureBlocked === 'binary', 'the capture after it is refused');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(server.posted.filter((n) => n === 1), []);
  } finally { await companion.stop(); }
});

test('uploads run one at a time: a newer capture waits for an older upload still in flight', async () => {
  let isDown = false;
  let holdNext = false;
  let gate = null;
  const overlapped = [];
  const beforeUpload = async (route) => {
    if (gate !== null) { overlapped.push(route); return; }
    if (holdNext && route.endsWith('/snapshots')) {
      holdNext = false;
      await new Promise((release) => { gate = { release }; });
    }
  };
  const c = await started({ down: () => isDown, beforeUpload });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    const prepared = () => c.logs.filter((l) => l.event === 'snapshot_prepared');
    isDown = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => prepared().length >= 2, 'the upload is pending (5xx)');
    holdNext = true;
    isDown = false;
    await waitFor(() => gate !== null, 'the re-sent upload is in flight');
    const reads = c.server.pinReads();
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 3;\n');
    await waitFor(() => c.server.pinReads() > reads, 'the newer capture reserved its number');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(overlapped, [], 'nothing was uploaded while the older upload was in flight');
    const { release } = gate;
    gate = null;
    release();
    await waitFor(() => prepared().length >= 3 && c.server.accepted() === prepared().at(-1).sequence, 'the newer capture is accepted');
  } finally { gate?.release(); await c.companion.stop(); }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const headOf = (c) => JSON.parse(c.server.beats.at(-1) ?? '{}').captureHead;
const prepared = (c) => c.logs.filter((l) => l.event === 'snapshot_prepared');

test('the heartbeat reports the head of every capture: delivered, unsendable or undetermined', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    await waitFor(() => headOf(c) === captureDigest(c.server.last()), 'the head of the delivered capture');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'blocked');
    assert.match(headOf(c), /^[a-f0-9]{64}$/);
    assert.notEqual(headOf(c), captureDigest(c.server.last()), 'an unsendable state is no admitted snapshot');
    rmSync(path.join(c.root, 'bin.dat'));
    writeFileSync(path.join(c.root, 'src/locked.ts'), 'x\n', { mode: 0o000 });
    writeFileSync(path.join(c.root, 'src/first.ts'), 'x\n');
    await waitFor(() => headOf(c) === CAPTURE_UNDETERMINED, 'an undetermined head at once');
  } finally {
    await c.companion.stop();
    try { chmodSync(path.join(c.root, 'src/locked.ts'), 0o644); } catch { /* not created */ }
  }
});

test('only a content refusal the server records is reported as a block; staleness and a proxy 4xx are not', async () => {
  for (const [option, status, reason, expected] of [
    ['refuseSnapshots', 409, 'STALE_SPEC_REVISION', undefined], ['refuseSnapshots', 409, 'SEQUENCE_STALE', undefined],
    ['refuseSnapshots', 409, 'STALE_INTENT_REVISION', undefined], ['refuseSnapshots', 413, null, undefined],
    ['refuseSnapshots', 403, null, undefined],
    ['refuseSnapshots', 400, 'BLOB_MISSING', 'snapshot_refused'],
    ['refuseBlobs', 413, null, undefined], ['refuseBlobs', 403, null, undefined],
    ['refuseBlobs', 400, 'BLOB_DIGEST_MISMATCH', 'blob_refused'],
  ]) {
    const c = await started({ [option]: { status, reason } });
    try {
      await waitFor(() => c.logs.some((l) => l.event === 'snapshot_refused'), `${option} ${String(status)}: refused`);
      const seen = c.server.beats.length;
      await waitFor(() => c.server.beats.length > seen + 2, 'heartbeats after it');
      assert.equal(c.blockedAs(), expected, `${option} ${String(status)} ${String(reason)}`);
      // Not delivered, whatever the flag: the head says so.
      assert.match(headOf(c), /^[a-f0-9]{64}$/);
    } finally { await c.companion.stop(); }
  }
});

test('an oversized capture never throws away an older pending manifest', async () => {
  let isDown = false;
  const c = await started({ down: () => isDown });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    isDown = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => prepared(c).length >= 2, 'the upload is pending (5xx)');
    const older = prepared(c).at(-1).sequence;
    const big = path.join(c.root, 'out-gen', 'a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200));
    mkdirSync(big, { recursive: true });
    for (let i = 0; i < 1500; i += 1) writeFileSync(path.join(big, `generated-${String(i).padStart(6, '0')}.txt`), `${String(i)}\n`);
    await waitFor(() => c.blockedAs() === 'overlay_cap_exceeded', 'the oversized capture blocks');
    isDown = false;
    await waitFor(() => c.server.accepted() === older, 'the older pending manifest is still delivered');
    assert.notEqual(headOf(c), captureDigest(c.server.last()));
  } finally { await c.companion.stop(); }
});

test('a rejected upload does not stop the uploads after it', async () => {
  const c = await started({ brokenAnswers: 1 });
  try {
    await waitFor(() => c.logs.some((l) => l.event === 'loop_error') || c.server.posted.length > 0, 'the first upload');
    const before = c.server.posted.length;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.posted.length > before, 'the next upload is sent');
  } finally { await c.companion.stop(); }
});

test('a head the server does not hold, with nothing pending, is sent once per (head, server digest)', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    for (const claimed of ['f'.repeat(64), 'e'.repeat(64)]) {
      const before = c.server.accepted();
      c.server.held.digest = claimed;
      await waitFor(() => c.server.accepted() > before, 'the current state is sent again');
      const once = c.server.accepted();
      const seen = c.server.beats.length;
      await waitFor(() => c.server.beats.length > seen + 5, 'later heartbeats');
      assert.equal(c.server.accepted(), once, 'once for this pair');
    }
    assert.equal(c.logs.filter((l) => l.event === 'not_delivered').length, 2);
  } finally { await c.companion.stop(); }
});

test('a head whose upload did not get through goes out at once, not on the next period', async () => {
  let isDown = false;
  const c = await started({ heartbeatMs: 60_000, down: () => isDown });
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    isDown = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => prepared(c).length >= 2, 'the upload is pending (5xx)');
    await waitFor(() => headOf(c) !== undefined && headOf(c) !== captureDigest(c.server.last()), 'an immediate heartbeat with the new head');
  } finally { await c.companion.stop(); }
});

test('a store whose newest pending manifest is oversized still delivers the older one', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), { roomId: 'ws.room', sessionId: PT });
  const manifestOf = (sequence, files) => ({
    protocolVersion: '0.2.0', projectId: 'ws.room', sessionId: PT, epochId: 'epoch.demo',
    baseCommit: fixture.baseCommit, sequence, specRevision: 1, intentRevision: 1, files, manifestHash: `h${String(sequence)}`,
  });
  const older = store.reserve(0);
  store.prepare(older, manifestOf(older, []));
  const newer = store.reserve(0);
  const many = Array.from({ length: 12_000 }, (_, i) => ({ path: `gen/old-${String(i).padStart(6, '0')}-xxxxxxxxxxxxxxxxxxxxxxxx`, operation: 'delete', sha256: null, size: 0, mode: '100644' }));
  store.prepare(newer, manifestOf(newer, many));
  store.close();
  // The start-up capture is refused (a binary file), so nothing newer supersedes the older one.
  writeFileSync(path.join(fixture.worktrees.a, 'bin.dat'), Buffer.from([0, 1, 2]));
  const server = fakeServer(fixture);
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: fixture.worktrees.a, stateDir, heartbeatMs: 40, pollMs: 40, fetchImpl: server.fetchImpl,
  });
  try {
    await waitFor(() => server.posted.includes(older), 'the older manifest is sent');
    assert.ok(!server.posted.includes(newer));
  } finally { await companion.stop(); }
});

test('one save: the new head goes ahead of the upload on one extra heartbeat, and nothing is sent twice', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    await new Promise((r) => setTimeout(r, 300));
    const beats = c.server.beats.length;
    const posted = c.server.posted.length;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.posted.length > posted, 'the save is uploaded');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(c.server.beats.length, beats + 1);
    assert.equal(c.server.posted.length, posted + 1);
    // Every admission, the start-up one included, found the server already holding its head.
    for (const a of c.server.admissions) assert.equal(a.head, a.digest);
  } finally { await c.companion.stop(); }
});

test('a slow upload or a slow pin read is not taken for an undelivered head', async () => {
  let slow = false;
  const c = await started({ beforeUpload: async () => { if (slow) await sleep(600); } });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    const posted = c.server.posted.length;
    slow = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.posted.length > posted, 'the save is uploaded');
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(c.server.posted.length, posted + 1);
    assert.deepEqual(c.logs.filter((l) => l.event === 'not_delivered'), []);
  } finally { await c.companion.stop(); }
});

test('an answer that left before an admission is not taken for an undelivered head', async () => {
  let slow = false;
  // The upload takes a while, so a heartbeat leaves during it and is answered after it is over.
  const c = await started({
    heartbeatMs: 40,
    hold: async () => { if (slow) await sleep(250); },
    beforeUpload: async () => { if (slow) await sleep(100); },
  });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    await sleep(300);
    const posted = c.server.posted.length;
    slow = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.posted.length > posted, 'the save is uploaded');
    await sleep(1500);
    assert.equal(c.server.posted.length, posted + 1);
    assert.deepEqual(c.logs.filter((l) => l.event === 'not_delivered'), []);
  } finally { slow = false; await c.companion.stop(); }
});

test('a number the server ignores is passed and sent again at once, not on the next period', async () => {
  let slow = false;
  const c = await started({ heartbeatMs: 3_000, hold: async () => { if (slow) await sleep(300); } });
  try {
    await waitFor(() => c.server.accepted() > 0, 'started');
    await sleep(300);
    c.server.stored.order = 900;
    const seen = c.server.beats.length;
    await waitFor(() => c.server.beats.length > seen, 'the next periodic heartbeat, which is ignored');
    const at = Date.now();
    await waitFor(() => c.server.beats.length > seen + 1, 'the heartbeat past the server number');
    assert.ok(Date.now() - at < 1_000);
    assert.ok(c.server.stored.order > 900);
    // The same when the ignored one announces a save: it is no acknowledgement. The heartbeats are
    // slow, so an upload that did not wait for the repeat would arrive before the server has it.
    slow = true;
    c.server.stored.order = 5_000;
    const admitted = c.server.admissions.length;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.admissions.length > admitted, 'the save is admitted');
    assert.equal(c.server.admissions.at(-1).head, c.server.admissions.at(-1).digest);
  } finally { await c.companion.stop(); }
});

// The server holds a number not below this state directory's first (lost, or restored from an older
// copy), 1 being the tie: that heartbeat is ignored, so it is no acknowledgement either.
for (const storedOrder of [1, 500]) test(`the first heartbeat is undetermined and goes out before a pending manifest is re-sent (server holds ${String(storedOrder)})`, async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), { roomId: 'ws.room', sessionId: PT });
  const sequence = store.reserve(0);
  store.prepare(sequence, {
    protocolVersion: '0.2.0', projectId: 'ws.room', sessionId: PT, epochId: 'epoch.demo',
    baseCommit: fixture.baseCommit, sequence, specRevision: 1, intentRevision: 1, files: [], manifestHash: 'h1',
  });
  store.close();
  const server = fakeServer(fixture, { storedOrder });
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: fixture.worktrees.a, stateDir, heartbeatMs: 60_000, pollMs: 40, fetchImpl: server.fetchImpl,
  });
  try {
    assert.equal(server.admissions[0].head, CAPTURE_UNDETERMINED);
    const order = server.requests.map((r) => r.route);
    assert.ok(order.indexOf('/participants/heartbeat') >= 0);
    assert.ok(order.indexOf('/participants/heartbeat') < order.indexOf('/rooms/ws.room/snapshots'));
    assert.equal(JSON.parse(server.beats[0]).captureHead, CAPTURE_UNDETERMINED);
    assert.ok(server.beats.every((b) => /^([a-f0-9]{64}|undetermined)$/.test(JSON.parse(b).captureHead)));
    const orders = server.beats.map((b) => JSON.parse(b).captureOrder);
    assert.ok(orders.every((n, i) => Number.isSafeInteger(n) && (i === 0 || n > orders[i - 1])), String(orders));
  } finally { await companion.stop(); }
});

test('nothing is uploaded until the server acknowledges the head; the manifest stays pending', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    for (const status of [0, 500]) {
      const posted = c.server.posted.length;
      const blobs = () => c.server.requests.filter((r) => r.route.includes('/blobs/')).length;
      const sent = blobs();
      c.server.fail.beat.push(...Array(2000).fill(status));
      writeFileSync(path.join(c.root, 'src/ordinary.ts'), `export const ordinary = ${String(status + 7)};\n`);
      await waitFor(() => c.logs.filter((l) => l.event === 'snapshot_pending').length > 0, 'pending');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(c.server.posted.length, posted, `status ${String(status)}`);
      assert.equal(blobs(), sent, `status ${String(status)}`);
      c.server.fail.beat.length = 0;
      await waitFor(() => c.server.posted.length > posted, 'delivered once a heartbeat is answered');
      assert.equal(c.server.admissions.at(-1).head, c.server.admissions.at(-1).digest);
      c.logs.length = 0;
    }
  } finally { await c.companion.stop(); }
});

test('a capture that fails before or after its overlay never leaves the old head standing', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  const blobsDir = path.join(c.stateDir, 'blobs');
  const save = (n) => writeFileSync(path.join(c.root, 'src/ordinary.ts'), `export const ordinary = ${String(n)};\n`);
  const PATH = process.env.PATH;
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    const old = c.server.stored.head;
    assert.equal(old, captureDigest(c.server.last()));
    // After the overlay: the server is told the new head although nothing can be sent.
    chmodSync(blobsDir, 0o500);
    save(2);
    await waitFor(() => c.server.stored.head !== old, 'unwritable blob store: the new head');
    assert.match(c.server.stored.head, /^[a-f0-9]{64}$/);
    chmodSync(blobsDir, 0o700);
    const second = c.server.stored.head;
    c.server.fail.latest.push(503);
    save(3);
    await waitFor(() => c.server.stored.head !== second, 'a failed pin read: the new head');
    assert.match(c.server.stored.head, /^[a-f0-9]{64}$/);
    assert.notEqual(c.server.stored.head, captureDigest(c.server.last()));
    // Before the overlay: git cannot be spawned.
    process.env.PATH = path.join(c.stateDir, 'no-such-dir');
    save(4);
    await waitFor(() => c.server.stored.head === CAPTURE_UNDETERMINED, 'no git: undetermined');
    process.env.PATH = PATH;
    save(5);
    await waitFor(() => c.server.stored.head === captureDigest(c.server.last()) && c.server.stored.head !== old, 'recovered');
  } finally {
    process.env.PATH = PATH;
    chmodSync(blobsDir, 0o700);
    await c.companion.stop();
  }
});

test('408, 425 and 429 leave the manifest pending, and it is delivered', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first capture is accepted');
    let n = 1;
    for (const kind of ['blob', 'snapshot']) {
      for (const status of [408, 425, 429, { foreign: 403 }, { foreign: 200 }]) {
        const admitted = c.server.admissions.length;
        c.server.fail[kind].push(status);
        n += 1;
        writeFileSync(path.join(c.root, 'src/ordinary.ts'), `export const ordinary = ${String(n)};\n`);
        await waitFor(() => c.server.admissions.length > admitted, `${kind} ${JSON.stringify(status)}: delivered`);
      }
    }
    assert.deepEqual(c.logs.filter((l) => l.event === 'snapshot_refused'), []);
  } finally { await c.companion.stop(); }
});

test('a companion whose state directory was lost continues from the server number', async () => {
  const c = await started({ heartbeatMs: 60_000, storedOrder: 500 });
  try {
    await waitFor(() => c.server.accepted() > 0, 'uploads go through');
    assert.ok(c.server.stored.order > 500);
    assert.equal(c.server.stored.head, captureDigest(c.server.last()));
    assert.equal(c.server.admissions[0].head, c.server.admissions[0].digest);
    assert.ok(c.server.beats.length <= 4, String(c.server.beats.length));
  } finally { await c.companion.stop(); }
});

// ---- faults at the moment of a save ----

const saveAs = (c, n) => writeFileSync(path.join(c.root, 'src/ordinary.ts'), `export const ordinary = ${String(n)};\n`);
const atRest = async (c) => {
  await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
  await sleep(300);
};

test('an unacknowledged heartbeat is retried about once a second, and stops once acknowledged', async () => {
  for (const status of [0, 503, { foreign: 403 }]) {
    // A long poll: the retries under test are the heartbeat's own, not the pending upload's.
    const c = await started({ heartbeatMs: 60_000, pollMs: 60_000 });
    try {
      await atRest(c);
      const old = c.server.stored.head;
      const before = c.server.beats.length;
      c.server.fail.beat.push(...Array(100).fill(status));
      saveAs(c, 2);
      await sleep(3_600);
      const during = c.server.beatTimes.slice(before);
      assert.ok(during.length >= 3 && during.length <= 5, `${String(status)}: ${String(during.length)} beats in 3.6 s`);
      assert.ok(during.every((t, i) => i === 0 || t - during[i - 1] >= 900), String(during));
      const posted = c.server.posted.length;
      c.server.fail.beat.length = 0;
      const back = Date.now();
      await waitFor(() => c.server.stored.head !== old, 'the head is told');
      assert.ok(Date.now() - back < 2_000);
      // Contact is back: the pending manifest goes now, not on the next poll.
      await waitFor(() => c.server.posted.length > posted, 'delivered');
      await sleep(300);
      const settled = c.server.beats.length;
      await sleep(2_200);
      assert.equal(c.server.beats.length, settled, 'no more once acknowledged');
    } finally { await c.companion.stop(); }
  }
});

test('retries are spread, so companions do not return to a restarted server in step', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  const random = Math.random;
  try {
    await atRest(c);
    const before = c.server.beats.length;
    Math.random = () => 0.999;
    c.server.fail.beat.push(...Array(100).fill(503));
    saveAs(c, 2);
    await waitFor(() => c.server.beats.length >= before + 3, 'three attempts');
    const [a, b, d] = c.server.beatTimes.slice(before);
    assert.ok(b - a >= 1_400 && d - b >= 1_400, `${String(b - a)} ${String(d - b)}`);
  } finally { Math.random = random; c.server.fail.beat.length = 0; await c.companion.stop(); }
});

test('a lost heartbeat repeating the acknowledged head waits its period: no fast retries through an outage', async () => {
  const c = await started({ heartbeatMs: 3_000 });
  try {
    await atRest(c);
    const before = c.server.beats.length;
    c.server.fail.beat.push(...Array(100).fill(503));
    await waitFor(() => c.server.beats.length > before, 'the periodic heartbeat, which fails');
    await sleep(2_400);
    assert.equal(c.server.beats.length, before + 1);
  } finally { c.server.fail.beat.length = 0; await c.companion.stop(); }
});

test('an undo after a heartbeat whose answer was lost is retried: the server may hold the newer head', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await atRest(c);
    const old = c.server.stored.head;
    c.server.fail.beat.push('lost', ...Array(100).fill(503));
    saveAs(c, 2);
    await waitFor(() => c.server.stored.head !== old, 'the newer head arrived, unanswered');
    saveAs(c, 1); // back to what was acknowledged before
    await sleep(4_500); // longer than any heartbeat already queued for the undo
    c.server.fail.beat.length = 0;
    const back = Date.now();
    await waitFor(() => c.server.stored.head === old, 'the server is told again');
    assert.ok(Date.now() - back < 2_500, String(Date.now() - back));
  } finally { c.server.fail.beat.length = 0; await c.companion.stop(); }
});

test('a manifest left pending by a lost announcement is sent as soon as contact returns, not on the next poll', async () => {
  const c = await started({ heartbeatMs: 60_000, pollMs: 60_000 });
  try {
    await atRest(c);
    const admitted = c.server.admissions.length;
    c.server.fail.beat.push(...Array(100).fill(503));
    saveAs(c, 2);
    await waitFor(() => c.logs.some((l) => l.event === 'snapshot_pending'), 'the upload is pending');
    c.server.fail.beat.length = 0;
    const back = Date.now();
    await waitFor(() => c.server.admissions.length > admitted, 'delivered');
    assert.ok(Date.now() - back < 2_500, String(Date.now() - back));
  } finally { c.server.fail.beat.length = 0; await c.companion.stop(); }
});

test('a pin read lost in the same blip is taken again soon after contact returns', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await atRest(c);
    const admitted = c.server.admissions.length;
    c.server.fail.beat.push(...Array(100).fill(503));
    c.server.fail.latest.push(...Array(100).fill(503));
    saveAs(c, 2);
    // Long enough that the backed-off retry (2 s, then 4 s) would not come for another 2 s.
    await sleep(3_800);
    c.server.fail.beat.length = 0;
    c.server.fail.latest.length = 0;
    const back = Date.now();
    await waitFor(() => c.server.admissions.length > admitted, 'delivered with no further save');
    assert.ok(Date.now() - back < 1_900, String(Date.now() - back));
  } finally { await c.companion.stop(); }
});

test('a capture lost to a fault is taken again in about 2 s, with no further save', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  const PATH = process.env.PATH;
  try {
    await atRest(c);
    const admitted = c.server.admissions.length;
    process.env.PATH = path.join(c.stateDir, 'no-such-dir');
    saveAs(c, 2);
    await waitFor(() => c.server.stored.head === CAPTURE_UNDETERMINED, 'no git: undetermined');
    process.env.PATH = PATH;
    const back = Date.now();
    await waitFor(() => c.server.admissions.length > admitted, 'delivered');
    assert.ok(Date.now() - back < 4_000, String(Date.now() - back));
  } finally { process.env.PATH = PATH; await c.companion.stop(); }
});

test('a new head from a refused capture is announced at once, the block unchanged', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await atRest(c);
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'blocked');
    await sleep(1_100);
    const old = c.server.stored.head;
    const errors = () => c.logs.filter((l) => l.event === 'capture_error').length;
    const seen = errors();
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 9;\n');
    await waitFor(() => errors() > seen, 'refused again');
    await sleep(100);
    assert.notEqual(c.server.stored.head, old);
  } finally { await c.companion.stop(); }
});

test('a clean stop tells a head the server has not acknowledged', async () => {
  let slow = false;
  const c = await started({ heartbeatMs: 400, hold: async () => { if (slow) await sleep(1_500); } });
  try {
    await atRest(c);
    const old = c.server.stored.head;
    const seen = c.server.beats.length;
    slow = true;
    await waitFor(() => c.server.beats.length > seen, 'a regular heartbeat is in flight');
    // Unsupported source: a new head with no upload, so only a heartbeat can carry it.
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await sleep(800);
    slow = false;
    await c.companion.stop();
    assert.notEqual(c.server.stored.head, old);
    assert.equal(JSON.parse(c.server.beats.at(-1)).captureHead, c.server.stored.head);
    assert.deepEqual(c.logs.filter((l) => l.event === 'not_included'), []);
  } finally { await c.companion.stop(); }
});

test('finished or left: the companion stops, and says so when the last save was not included', async () => {
  for (const delivered of [true, false]) {
    let isDown = false;
    const c = await started({ heartbeatMs: 300, down: () => isDown });
    try {
      await atRest(c);
      isDown = !delivered;
      const posted = c.server.posted.length;
      saveAs(c, 2);
      await waitFor(() => c.server.posted.length > posted, 'uploaded or tried');
      await sleep(200);
      c.server.gone.on = true;
      assert.equal(await c.companion.done, 'participant_finished');
      const said = c.logs.filter((l) => l.event === 'not_included');
      assert.equal(said.length, delivered ? 0 : 1);
      if (!delivered) assert.match(said[0].message, /not included.*join the room again/);
      const beats = c.server.beats.length;
      await sleep(1_500);
      assert.equal(c.server.beats.length, beats, 'nothing more after it ended');
    } finally { await c.companion.stop(); }
  }
});

test('each kind of request has its own timeout: the pin read a fixed one, the others doubling up to 30 s until answered', async () => {
  const asked = [];
  const real = AbortSignal.timeout;
  let hang = true;
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    asked.push(ms);
    if (hang) queueMicrotask(() => controller.abort(new DOMException('timeout', 'TimeoutError')));
    return controller.signal;
  };
  try {
    const transport = createTransport({
      origin: 'http://127.0.0.1:1', credential: 'fixture-credential',
      fetchImpl: async (_url, init) => {
        await Promise.resolve();
        if (init.signal.aborted) throw init.signal.reason;
        return reply({});
      },
    });
    const run = async (call) => { asked.length = 0; await call().catch(() => {}); return asked[0]; };
    const calls = {
      latest: () => transport.latest('r'), events: () => transport.events('r', 0, 1),
      receipt: () => transport.receipt('r', 1), manifest: () => transport.postSnapshot('r', {}),
      blob: () => transport.putBlob('r', 'a', Buffer.from('x')),
      beat: () => transport.heartbeat({}, { withinMs: 2_000 }),
    };
    const seen = async (call, times) => { const all = []; for (let i = 0; i < times; i += 1) all.push(await run(call)); return all; };
    assert.deepEqual(await seen(calls.latest, 3), [5_000, 5_000, 5_000]);
    assert.deepEqual(await seen(calls.events, 5), [5_000, 10_000, 20_000, 30_000, 30_000]);
    // Untouched by what the events did.
    assert.deepEqual(await seen(calls.receipt, 2), [5_000, 10_000]);
    assert.deepEqual(await seen(calls.manifest, 3), [10_000, 20_000, 30_000]);
    assert.deepEqual(await seen(calls.blob, 2), [30_000, 30_000]);
    assert.deepEqual(await seen(calls.beat, 2), [2_000, 2_000]);
    hang = false;
    await run(calls.events);
    await run(calls.manifest);
    assert.deepEqual([await run(calls.events), await run(calls.manifest)], [5_000, 10_000]);
  } finally { AbortSignal.timeout = real; }
});

test('only the server\'s own answers count: anything said in its place is a fault', () => {
  const own = { ok: false, error: { code: 'CONFLICT' } };
  for (const [status, body, expected] of [
    [200, { ok: true, data: {} }, 'ok'], [200, null, 'fault'], [200, {}, 'fault'],
    [403, own, 'refused'], [409, own, 'refused'], [403, null, 'fault'], [404, {}, 'fault'], [403, { message: 'no' }, 'fault'],
    [408, own, 'fault'], [425, own, 'fault'], [429, own, 'fault'], [500, own, 'fault'], [503, null, 'fault'],
  ]) assert.equal(verdict({ status, body }), expected, `${String(status)} ${JSON.stringify(body)}`);
});

test('stop ends the requests still waiting', async () => {
  const transport = createTransport({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential',
    fetchImpl: (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
  });
  const waiting = transport.putBlob('r', 'a', Buffer.from('x'));
  transport.abort();
  await assert.rejects(waiting, { code: 'UNREACHABLE' });
});

test('a participant id that is not the wire form is refused before it reaches a path', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const parent = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(parent);
  const stateDir = path.join(parent, 'state');
  const run = (sessionId) => runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: fixture.worktrees.a, stateDir, heartbeatMs: 60_000, pollMs: 60_000,
    fetchImpl: fakeServer(fixture, { sessionId }).fetchImpl,
  });
  for (const bad of [
    `${PT}/x`, `pt./../../escape`, '..', `${PT}..`, `${PT}\\x`, `${PT}\0`, `${PT}x`, `${PT}\n`,
    `x${PT}`, PT.toUpperCase(), 'pt.one', '', 7, null, [PT],
  ]) {
    await assert.rejects(run(bad), (error) => error.code === 'BAD_SESSION_ID', JSON.stringify(bad));
    assert.deepEqual(readdirSync(parent), [], JSON.stringify(bad));
  }
  // A real id works, and so does the next one in the same directory: a rejoin.
  const next = PT.replace(/1$/, '2');
  for (const sessionId of [PT, next]) await (await run(sessionId)).stop();
  assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith('.sqlite') || f.includes('.sqlite.pt')).toSorted(),
    ['transport.sqlite', `transport.sqlite.${next}`]);
});

// ---- requests that hang: no answer and no error ---------------------------------------------

/** Holds a request until `open()`; its own timeout or a stop ends it, as fetch would. */
const hold = (init, opened = new Promise(() => {})) => Promise.race([
  opened,
  new Promise((_, reject) => {
    if (init.signal.aborted) reject(init.signal.reason);
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  }),
]);
const BEAT = '/participants/heartbeat';
/** Heartbeats and pin reads of the save are under test, not the poll or the period. */
const QUIET = { heartbeatMs: 60_000, pollMs: 60_000 };
/** The clock the companion measures its intervals with, moved on by hand. */
function clock() {
  const real = performance.now.bind(performance);
  let offset = 0;
  performance.now = () => real() + offset;
  return { pass: (ms) => { offset += ms; }, restore: () => { performance.now = real; } };
}
const quiet = (c) => assert.deepEqual(c.logs.filter((l) => l.event === 'loop_error'), []);

test('an unanswered heartbeat never holds back the next: about one a second while the head is unacknowledged, few waiting', async () => {
  let hang = false;
  let waiting = 0;
  let most = 0;
  const gate = async (route, init) => {
    if (!hang || route !== BEAT) return;
    most = Math.max(most, (waiting += 1));
    try { await hold(init); } finally { waiting -= 1; }
  };
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    const old = c.server.stored.head;
    const before = c.server.requests.filter((r) => r.route === BEAT).length;
    const times = [];
    hang = true;
    const saved = Date.now();
    saveAs(c, 2);
    let seen = before;
    while (Date.now() - saved < 11_000) {
      const n = c.server.requests.filter((r) => r.route === BEAT).length;
      for (; seen < n; seen += 1) times.push(Date.now() - saved);
      await sleep(20);
    }
    assert.ok(times[0] < 1_000, `the head left after ${String(times[0])} ms`);
    assert.ok(times.length >= 7 && times.length <= 11, `${String(times.length)} in 11 s: ${times.join(' ')}`);
    assert.ok(times.every((t, i) => i === 0 || t - times[i - 1] >= 900), times.join(' '));
    assert.ok(most <= 6, `${String(most)} waiting at once`);
    assert.equal(c.server.posted.length, 1, 'nothing uploaded unacknowledged');
    hang = false;
    const back = Date.now();
    await waitFor(() => c.server.stored.head !== old, 'told once requests get through');
    assert.ok(Date.now() - back < 1_700, String(Date.now() - back));
    await waitFor(() => c.server.posted.length > 1, 'and delivered');
  } finally { await c.companion.stop(); }
});

test('a server slower than the short heartbeat timeout is still heard', async () => {
  let slow = false;
  const gate = async (route, init) => { if (slow && route === BEAT) await hold(init, sleep(7_000)); };
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    slow = true;
    saveAs(c, 2);
    await waitFor(() => c.server.posted.length > 1, 'delivered through answers 7 s late');
  } finally { await c.companion.stop(); }
});

test('an ignored newest heartbeat, or a number above all of ours, is passed at once; an older one overtaken is not', async () => {
  let delay = 0;
  const gate = async (route, init) => {
    if (route !== BEAT || delay === 0) return;
    const ms = delay;
    delay = 0;
    await hold(init, sleep(ms));
  };
  const beats = (c) => c.server.requests.filter((r) => r.route === BEAT).length;
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    // The first heartbeat of the save is held, so the later ones overtake it.
    delay = 2_500;
    const before = beats(c);
    saveAs(c, 2);
    await waitFor(() => c.server.posted.length > 1, 'delivered by a later heartbeat');
    await sleep(2_000);
    const settled = beats(c);
    await sleep(1_500);
    assert.equal(beats(c), settled, 'the overtaken answer started nothing');
    assert.equal(settled - before, 2, 'the held one and the one that overtook it');
  } finally { await c.companion.stop(); }
  // A lost state directory: at once, not after the retry pause.
  const lost = await started({ ...QUIET, storedOrder: 500 });
  try {
    await waitFor(() => lost.server.beats.length >= 2, 'a second heartbeat');
    assert.ok(lost.server.beatTimes[1] - lost.server.beatTimes[0] < 500);
    assert.equal(JSON.parse(lost.server.beats[1]).captureOrder, 501);
  } finally { await lost.companion.stop(); }
  // Ignored with no capture coming behind it: the second one still follows at once.
  const behind = await started(QUIET);
  try {
    await atRest(behind);
    behind.server.stored.order = 10_000;
    const n = behind.server.beats.length;
    saveAs(behind, 2);
    await waitFor(() => behind.server.beats.length >= n + 2, 'told again');
    assert.ok(behind.server.beatTimes[n + 1] - behind.server.beatTimes[n] < 500);
  } finally { await behind.companion.stop(); }
  // And with answers slower than the retry pause, where no answer is ever to the newest.
  const slow = await started({ ...QUIET, storedOrder: 500, gate: async (route, init) => { if (route === BEAT) await hold(init, sleep(1_800)); } });
  try {
    await waitFor(() => slow.server.accepted() > 0, 'delivered');
  } finally { await slow.companion.stop(); }
});

test('a hanging upload does not delay the next save, and the superseded manifest is never posted', async () => {
  let armed = false;
  let release;
  const gate = async (route, init) => {
    if (!armed || !route.includes('/blobs/')) return;
    armed = false;
    await hold(init, new Promise((r) => { release = r; }));
  };
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    armed = true;
    saveAs(c, 2);
    await waitFor(() => release !== undefined, 'the upload hangs');
    const hanging = c.server.stored.head;
    const saved = Date.now();
    saveAs(c, 3);
    await waitFor(() => c.server.stored.head !== hanging, 'the next head');
    assert.ok(Date.now() - saved < 1_500, String(Date.now() - saved));
    await waitFor(() => prepared(c).length >= 3, 'the next manifest is prepared');
    assert.equal(c.server.posted.length, 1);
    // Saved again with the same content: what is waiting stands, nothing more is queued.
    saveAs(c, 3);
    await sleep(900);
    assert.equal(prepared(c).length, 3);
    release();
    await waitFor(() => c.server.posted.length > 1, 'the newest is delivered');
    await sleep(500);
    assert.equal(c.server.posted.length, 2, 'the superseded manifest was never posted');
    assert.equal(c.server.admissions.at(-1).digest, c.server.stored.head);
  } finally { await c.companion.stop(); }
});

test('a superseded upload that is then refused does not block the newer capture', async () => {
  let armed = false;
  let release;
  const gate = async (route, init) => {
    if (!armed || !route.includes('/blobs/')) return;
    armed = false;
    await hold(init, new Promise((r) => { release = r; }));
    return new Response(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'no', details: ['BLOB_CREDENTIAL_REFUSED'] } }), { status: 400 });
  };
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    armed = true;
    saveAs(c, 2);
    await waitFor(() => release !== undefined, 'the upload hangs');
    saveAs(c, 3);
    await waitFor(() => prepared(c).length >= 3, 'the next manifest is prepared');
    release();
    await waitFor(() => c.server.posted.length > 1, 'the newer one is delivered');
    await sleep(1_300);
    assert.ok(c.server.beats.every((b) => JSON.parse(b).captureBlocked === undefined));
    assert.equal(c.logs.filter((l) => l.event === 'snapshot_refused').length, 1);
  } finally { await c.companion.stop(); }
});

test('an undelivered head is sent again no more than once in 30 s, and again after that', async () => {
  const time = clock();
  const c = await started({ heartbeatMs: 100, pollMs: 60_000 });
  try {
    await atRest(c);
    c.server.held.digest = 'f'.repeat(64); // the server claims a snapshot that is never ours
    await waitFor(() => c.server.posted.length === 2, 'sent again');
    await sleep(700);
    assert.equal(c.server.posted.length, 2);
    time.pass(31_000);
    await waitFor(() => c.server.posted.length === 3, 'and again 30 s later');
    await sleep(700);
    assert.equal(c.server.posted.length, 3);
    assert.equal(c.logs.filter((l) => l.event === 'not_delivered').length, 1);
  } finally { time.restore(); await c.companion.stop(); }
});

test('source the server refused for what it is is never uploaded again; a refusal that may pass is tried less and less often', async () => {
  for (const [reason, uploads] of [['BLOB_CREDENTIAL_REFUSED', [1, 1, 1, 1]], ['BLOB_DIGEST_MISMATCH', [2, 3, 3, 4]]]) {
    const time = clock();
    const c = await started({ heartbeatMs: 100, pollMs: 60_000, refuseBlobs: { reason } });
    const puts = () => c.server.requests.filter((r) => r.route.includes('/blobs/')).length;
    try {
      await waitFor(() => puts() >= 1, 'refused');
      const seen = [];
      for (const wait of [0, 31_000, 31_000, 31_000]) {
        time.pass(wait);
        await sleep(700);
        // The 30 s sweep, on top of the delivered check.
        seen.push(puts());
      }
      assert.deepEqual(seen, uploads, reason);
      assert.equal(c.blockedAs(), 'blob_refused');
    } finally { time.restore(); await c.companion.stop(); }
  }
});

test('finished before the loops exist: it stops cleanly', async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const server = fakeServer(fixture);
  server.gone.on = true;
  const logs = [];
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room',
    worktree: fixture.worktrees.a, stateDir, fetchImpl: server.fetchImpl,
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const why = await Promise.race([companion.done, sleep(8_000).then(() => 'never')]);
  assert.equal(why, 'participant_finished', JSON.stringify(logs));
  assert.deepEqual(logs.filter((l) => l.event === 'loop_error' || l.event === 'started'), []);
});

test('stop ends within its bound in the middle of any hang, and never uses the closed store', async () => {
  for (const stuck of ['/snapshots/latest', '/blobs/', BEAT, '/events']) {
    let hang = false;
    const gate = async (route, init) => { if (hang && route.includes(stuck)) await hold(init); };
    const c = await started({ heartbeatMs: 200, pollMs: 200, gate });
    await atRest(c);
    hang = true;
    saveAs(c, 2);
    await sleep(900);
    const from = Date.now();
    await c.companion.stop();
    assert.ok(Date.now() - from < 10_500, `${stuck}: ${String(Date.now() - from)}`);
    const lines = c.logs.length;
    await sleep(500);
    assert.equal(c.logs.length, lines, `${stuck}: something ran after the stop`);
    // An aborted event page is a failed loop tick, not a use of the closed store.
    assert.deepEqual(c.logs.filter((l) => l.event === 'loop_error' && l.code !== 'UNREACHABLE'), [], stuck);
  }
});

test('a capture that keeps failing is taken again less and less often', async () => {
  let down = false;
  const gate = async (route) => (down && route.endsWith('/snapshots/latest') ? new Response('{}', { status: 503 }) : undefined);
  const c = await started({ ...QUIET, gate });
  try {
    await atRest(c);
    down = true;
    const reads = () => c.server.requests.filter((r) => r.route.endsWith('/snapshots/latest')).length;
    const before = reads();
    saveAs(c, 2);
    await sleep(9_000); // the save, then 2 s and 4 s later: not every 2 s
    assert.equal(reads() - before, 3);
    quiet(c);
  } finally { await c.companion.stop(); }
});

test('a body that never arrives is no answer', async () => {
  const real = AbortSignal.timeout;
  const asked = [];
  AbortSignal.timeout = (ms) => {
    asked.push(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), 10);
    return controller.signal;
  };
  try {
    const transport = createTransport({
      origin: 'http://127.0.0.1:1', credential: 'fixture-credential',
      fetchImpl: async (_url, init) => ({ status: 200, json: () => hold(init) }),
    });
    await assert.rejects(transport.events('r', 0, 1), { code: 'UNREACHABLE' });
    await assert.rejects(transport.events('r', 0, 1), { code: 'UNREACHABLE' });
    assert.deepEqual(asked, [5_000, 10_000]);
  } finally { AbortSignal.timeout = real; }
});

// ---- a peer that resets the connection -------------------------------------------------------

test('only EINVAL from setTypeOfService is ignored; any other error from it is still thrown', () => {
  const socket = new net.Socket();
  // Node's own name for the socket's native handle.
  // oxlint-disable-next-line no-underscore-dangle
  const withErrno = (errno) => { socket._handle = { setTypeOfService: () => errno }; };
  withErrno(constants.errno.EINVAL * -1);
  assert.doesNotThrow(() => socket.setTypeOfService(0));
  withErrno(constants.errno.EPERM * -1);
  assert.throws(() => socket.setTypeOfService(1), { code: 'EPERM', syscall: 'setTypeOfService' });
  // oxlint-disable-next-line no-underscore-dangle
  socket._handle = null;
});

test('on a Node without setTypeOfService the guard installs nothing', () => {
  const guard = new URL('../../../../packages/contracts/dist/socket-guard.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `import net from 'node:net';
    delete net.Socket.prototype.setTypeOfService;
    await import(${JSON.stringify(guard)});
    if ('setTypeOfService' in net.Socket.prototype) process.exit(1);`]);
});

/** A real companion in its own process, with the real fetch and no error handler of its own.
 * `UNRELATED_AFTER` throws an unrelated uncaught error that long after it started. */
const CHILD = `
  const { runCompanion } = await import(process.env.COMPANION);
  const companion = await runCompanion({ ...JSON.parse(process.env.OPTIONS), log: (event) => console.log(event) });
  if (process.env.UNRELATED_AFTER) setTimeout(() => { throw new Error('unrelated failure'); }, Number(process.env.UNRELATED_AFTER));
  await companion.done;
`;

/** The stand-in server on a real socket, which can reset every connection as it accepts it. */
async function realProcess(env = {}) {
  const fixture = createFixture();
  fixtures.push(fixture);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-block-'));
  stateDirs.push(stateDir);
  const server = fakeServer(fixture);
  const peer = { resetting: false, resets: 0 };
  const web = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const answer = await server.fetchImpl(`http://127.0.0.1${req.url}`, { headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(answer.status).end(await answer.text());
  });
  // Connections already open, closed when the resets start so that every request needs a new one.
  const open = new Set();
  const listener = net.createServer((socket) => {
    socket.on('error', () => {});
    if (!peer.resetting) {
      open.add(socket);
      return void web.emit('connection', socket);
    }
    peer.resets += 1;
    socket.resetAndDestroy();
  });
  await new Promise((done) => listener.listen(0, '127.0.0.1', done));
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, ...env,
      COMPANION: new URL('../companion.mjs', import.meta.url).href,
      OPTIONS: JSON.stringify({
        origin: `http://127.0.0.1:${String(listener.address().port)}`, credential: 'fixture-credential', roomId: 'ws.room',
        worktree: fixture.worktrees.a, stateDir, heartbeatMs: 200, pollMs: 50,
      }),
    },
  });
  const output = { out: '', err: '' };
  child.stdout.on('data', (d) => { output.out += d; });
  child.stderr.on('data', (d) => { output.err += d; });
  const exited = new Promise((done) => child.on('exit', done));
  const cut = () => { for (const socket of open) socket.destroy(); };
  const close = async () => {
    child.kill('SIGKILL');
    await exited;
    listener.close();
    cut();
  };
  return { root: fixture.worktrees.a, server, peer, cut, child, output, exited, close };
}

test('a peer that resets every new connection does not end the companion; the save then gets through', async () => {
  const c = await realProcess();
  const heads = () => c.server.beats.map((b) => JSON.parse(b).captureHead);
  try {
    await waitFor(() => c.output.out.includes('started'), 'the companion started');
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 1;\n');
    await waitFor(() => c.server.accepted() > 0, 'the first save is accepted');
    const before = c.server.accepted();
    const oldHead = heads().at(-1);
    c.peer.resetting = true;
    c.cut();
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await new Promise((r) => setTimeout(r, 3_000));
    assert.equal(c.child.exitCode, null, c.output.err);
    assert.ok(c.peer.resets > 2, `the peer reset ${String(c.peer.resets)} connections`);
    c.peer.resetting = false;
    const back = Date.now();
    await waitFor(() => heads().at(-1) !== oldHead && heads().at(-1) !== CAPTURE_UNDETERMINED, 'the save is announced');
    assert.ok(Date.now() - back < 2_000, `announced after ${String(Date.now() - back)} ms`);
    await waitFor(() => c.server.accepted() > before, 'the save is delivered');
  } finally {
    await c.close();
  }
});

test('an unrelated uncaught error still ends the companion, with its message', async () => {
  const c = await realProcess({ UNRELATED_AFTER: '100' });
  try {
    assert.equal(await c.exited, 1);
    assert.match(c.output.err, /Error: unrelated failure/);
  } finally {
    await c.close();
  }
});

// ---- one line each of companion.mjs that nothing else holds ------------------------------------

/** Holds what it is given until `open`. */
function barrier() {
  const waiting = [];
  const gate = { closed: false, arrived: [], open: (i) => waiting[i]?.(), openAll: () => { gate.closed = false; for (const go of waiting) go(); } };
  gate.wait = async (body) => {
    if (!gate.closed) return;
    gate.arrived.push(body);
    await new Promise((go) => waiting.push(go));
  };
  return gate;
}

test('the answer to an overtaken heartbeat does not acknowledge the head, even the same head again', async () => {
  const beats = barrier();
  const c = await started({ heartbeatMs: 60_000, gate: async (route, init) => { if (route === '/participants/heartbeat') await beats.wait(init.body); } });
  const save = (text) => writeFileSync(path.join(c.root, 'src/ordinary.ts'), text);
  const sent = (head) => beats.arrived.filter((b) => JSON.parse(b).captureHead === head).length;
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first save is accepted');
    beats.closed = true;
    save('export const ordinary = 2;\n');
    await waitFor(() => beats.arrived.length > 0, 'a heartbeat with the second save');
    const second = JSON.parse(beats.arrived[0]).captureHead;
    save('export const ordinary = 3;\n');
    await waitFor(() => beats.arrived.some((b) => JSON.parse(b).captureHead !== second), 'a heartbeat with the third save');
    const again = sent(second);
    save('export const ordinary = 2;\n');
    await waitFor(() => sent(second) > again, 'a heartbeat with the second save again');
    const posted = c.server.posted.length;
    beats.open(0); // the first one's answer: the server may hold the third head by now
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.server.posted.length, posted, 'nothing is uploaded on an overtaken answer');
    beats.openAll();
    await waitFor(() => c.server.posted.length > posted, 'the current answer starts the upload');
  } finally {
    beats.openAll();
    await c.companion.stop();
  }
});

test('heartbeats are paced to about one a second while the server is failing', async () => {
  const c = await started();
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first save is accepted');
    c.server.fail.beat.push(...Array(200).fill(503));
    const from = c.server.beats.length;
    await waitFor(() => c.server.beats.length > from, 'the first failed heartbeat');
    await new Promise((r) => setTimeout(r, 1_500));
    const count = c.server.beats.length - from;
    assert.ok(count <= 4, `${String(count)} heartbeats in 1.5 s with a 40 ms period`);
  } finally {
    c.server.fail.beat.length = 0;
    await c.companion.stop();
  }
});

test('a clean stop sends the upload that is still pending', async () => {
  const c = await started({ heartbeatMs: 60_000, pollMs: 60_000 });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first save is accepted');
    const before = c.server.accepted();
    const posted = c.server.posted.length;
    c.server.fail.snapshot.push(503);
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.posted.length > posted, 'the upload that fails');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(c.server.accepted(), before);
    await c.companion.stop();
    assert.ok(c.server.accepted() > before, 'the stop delivered it');
  } finally {
    await c.companion.stop();
  }
});

test('a capture identical to the queued one still clears a block set in between', async () => {
  const uploads = barrier();
  const c = await started({ beforeUpload: async (route) => { if (route.endsWith('/snapshots')) await uploads.wait(route); } });
  try {
    await waitFor(() => c.server.accepted() > 0, 'the first save is accepted');
    uploads.closed = true;
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => uploads.arrived.length > 0, 'the second save is queued, its upload held');
    const prepares = () => c.logs.filter((l) => l.event === 'snapshot_prepared').length;
    const queued = prepares();
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.blockedAs() === 'binary', 'blocked');
    const unchanged = c.companion.state().counters.unchanged;
    rmSync(path.join(c.root, 'bin.dat'));
    await waitFor(() => c.companion.state().counters.unchanged > unchanged, 'the identical capture');
    assert.equal(prepares(), queued);
    uploads.openAll();
    await waitFor(() => c.blockedAs() === undefined, 'the queued upload clears the block');
  } finally {
    uploads.openAll();
    await c.companion.stop();
  }
});

test('nothing about comparing holds up a save, and a starting version is sent once', async () => {
  let down = true;
  const originals = [];
  const c = await started({ gate: (route) => {
    if (!route.includes('/originals/') && !route.endsWith('/changes')) return undefined;
    if (down) throw new TypeError('fetch failed');
    if (route.includes('/originals/')) originals.push(route);
    return undefined;
  } });
  try {
    // The fixture's README is tracked: changing it has a starting version to send.
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.accepted() > 0, 'saved although those routes never answer');
    down = false;
    const tracked = String(git(c.root, ['ls-files', 'src'])).split('\n')[0];
    assert.ok(tracked);
    for (const n of [3, 4]) {
      const admitted = c.server.admissions.length;
      writeFileSync(path.join(c.root, tracked), `changed ${String(n)}\n`);
      await waitFor(() => c.server.admissions.length > admitted, `save ${String(n)}`);
    }
    await waitFor(() => originals.length >= 1, 'the starting version');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(originals.length, 1);
  } finally { await c.companion.stop(); }
});

const answer = (status, message) => new Response(JSON.stringify(status === 200 ? { ok: true, data: {} } : { ok: false, error: { code: 'INVALID_INPUT', message, details: [] } }), { status });

for (const status of [400, 413]) {
  test(`a change list refused for what it is (${status}) is logged and not sent again`, async () => {
    const told = [];
    const c = await started({ gate: (route) => {
      if (!route.endsWith('/changes')) return undefined;
      told.push(route);
      return answer(status, 'refused for what it is');
    } });
    try {
      await waitFor(() => c.logs.some((l) => l.event === 'changes_refused' && l.status === status), 'logged');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(told.length, 1);
    } finally { await c.companion.stop(); }
  });
}

test('a change list the server cannot take now is sent again on a heartbeat, with no new save', async () => {
  let refuse = 2;
  const told = [];
  const c = await started({ gate: (route, init) => {
    if (!route.endsWith('/changes')) return undefined;
    told.push(JSON.parse(init.body).sequence);
    if (refuse > 0) { refuse -= 1; return answer(429, 'too many'); }
    return answer(200);
  } });
  try {
    await waitFor(() => told.length >= 3, 'sent again until it is taken');
    assert.equal(c.logs.filter((l) => l.event === 'changes_refused' && l.status === 429).length, 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(told.length, 3);
    assert.equal(c.server.admissions.length, 1);
  } finally { await c.companion.stop(); }
});

test('a starting version the list dropped is sent again when it is named again', async () => {
  const originals = [];
  const c = await started({ gate: (route) => {
    if (route.includes('/originals/')) originals.push(route);
    return route.includes('/originals/') || route.endsWith('/changes') ? answer(200) : undefined;
  } });
  try {
    await waitFor(() => c.server.admissions.length === 1, 'the first capture');
    const tracked = String(git(c.root, ['ls-files', 'src'])).split('\n')[0];
    assert.ok(tracked);
    const original = readFileSync(path.join(c.root, tracked));
    const save = async (content, label) => {
      const admitted = c.server.admissions.length;
      writeFileSync(path.join(c.root, tracked), content);
      await waitFor(() => c.server.admissions.length > admitted, label);
    };
    await save('edited\n', 'edited');
    await save(original, 'undone');
    await save('edited again\n', 'edited again');
    await waitFor(() => originals.length >= 2, 'sent again');
    assert.equal(originals.length, 2);
  } finally { await c.companion.stop(); }
});

test('a newer capture stops the telling of an older one', async () => {
  const told = [];
  let release;
  const held = new Promise((done) => { release = done; });
  let first = true;
  const c = await started({ gate: async (route, init) => {
    if (route.includes('/originals/')) {
      if (first) { first = false; await held; }
      return answer(200);
    }
    if (!route.endsWith('/changes')) return undefined;
    told.push(JSON.parse(init.body).sequence);
    return answer(200);
  } });
  const preparedCount = () => c.logs.filter((l) => l.event === 'snapshot_prepared').length;
  try {
    await waitFor(() => c.server.admissions.length === 1, 'the first capture');
    const tracked = String(git(c.root, ['ls-files', 'src'])).split('\n')[0];
    writeFileSync(path.join(c.root, tracked), 'edited\n');
    await waitFor(() => !first, 'the older one is being told');
    const before = preparedCount();
    writeFileSync(path.join(c.root, tracked), 'edited more\n');
    await waitFor(() => preparedCount() > before, 'a newer capture');
    // Neither save waited for the telling that hangs.
    await waitFor(() => c.server.admissions.length === 3, 'both are saved');
    release();
    await waitFor(() => told.length >= 2, 'the newer one is told');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(told.length, 2, String(told));
  } finally { release(); await c.companion.stop(); }
});
