// Whether the latest capture reached the server, reported on the heartbeat as `captureBlocked`
// (a reason code only). The state machine, its pin to the wire enum, and the real heartbeat body a
// companion sends over a fixture worktree whose capture is refused and then recovers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { UNSUPPORTED_REASONS } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture } from '../../proof/lib/fixture.mjs';
import { COMPANION_REASONS, createCaptureBlock } from '../capture-block.mjs';
import { CAPTURE_UNDETERMINED, captureDigest } from '../../../../packages/contracts/dist/capture.js';
import { oversized, runCompanion } from '../companion.mjs';
import { openTransportStore } from '../store.mjs';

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

/** A stand-in server: answers every companion route and records the heartbeat bodies. */
function fakeServer(fixture, { refuseBlobs = false, refuseSnapshots = false, oldServer = false, uploads = null, hold = null, down = null, sticky = false, beforeUpload = null, brokenAnswers = 0 } = {}) {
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
    if (route.endsWith('/snapshots/latest')) {
      pinReads += 1;
      return reply({
        sessionId: 'pt.one', participantState: 'active', epochId: 'epoch.demo',
        baseCommit: fixture.baseCommit, specRevision: 1, intentSpecRevision: 1, intentRevision: 1,
        sequence,
      });
    }
    if (route === '/participants/heartbeat') {
      beats.push(init.body);
      await hold?.(); // a slow answer keeps this heartbeat in flight
      // A server without the field refuses it as an unknown property.
      if (oldServer && JSON.parse(init.body).captureBlocked !== undefined) return invalid();
      return reply({
        observedAt: new Date().toISOString(),
        ...(held.block && { captureBlocked: held.block }),
        snapshotDigest: held.digest !== undefined ? held.digest : last && captureDigest(last),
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
      if (!refuseBlobs) return reply({ stored: 'written' });
      const { status = 400, reason = 'BLOB_CREDENTIAL_REFUSED' } = refuseBlobs === true ? {} : refuseBlobs;
      const refusal = { code: 'INVALID_INPUT', message: 'refused', details: reason ? [reason] : [] };
      return new Response(JSON.stringify({ ok: false, error: refusal }), { status });
    }
    if (route.endsWith('/snapshots')) {
      if (refuseSnapshots) {
        const { status = 400, reason = 'SNAPSHOT_PATH_REFUSED' } = refuseSnapshots === true ? {} : refuseSnapshots;
        return new Response(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'refused', details: reason ? [reason] : [] } }), { status });
      }
      const manifest = JSON.parse(init.body);
      sequence = manifest.sequence;
      last = manifest;
      if (!sticky) held.block = null;
      if (broken > 0) { broken -= 1; return reply(undefined); }
      return reply({ status: 'accepted', sequence, manifestHash: manifest.manifestHash, replayed: false });
    }
    if (route.includes('/events')) {
      return reply({ items: [], nextCursor: 0, hasMore: false, resetRequired: false, headSequence: 0 });
    }
    return reply({ throughSeq: 0 });
  };
  return { beats, posted, fetchImpl, accepted: () => sequence, held, pinReads: () => pinReads, last: () => last };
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
    worktree: root, stateDir, heartbeatMs: options.heartbeatMs ?? 40, pollMs: 40, fetchImpl: server.fetchImpl,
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
    assert.ok(c.server.beats.every((b) => JSON.parse(b).captureBlocked === 'binary'), 'never sent without the field');
  } finally { await c.companion.stop(); }
});

test('a restarted companion carries the block from its first heartbeat', async () => {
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
    assert.equal(JSON.parse(again.beats[0]).captureBlocked, 'binary');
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
  let held = false;
  const hold = () => (held ? Promise.resolve() : new Promise((r) => { held = true; release = r; }));
  const c = await started({ heartbeatMs: 60_000, hold });
  try {
    await waitFor(() => held && c.server.beats.length === 1, 'the first heartbeat is in flight');
    writeFileSync(path.join(c.root, 'bin.dat'), Buffer.from([0, 1, 2]));
    await waitFor(() => c.logs.some((l) => l.event === 'capture_error'), 'the block is set');
    release();
    await waitFor(() => c.blockedAs() === 'binary', 'a heartbeat right after the one in flight');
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
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), { roomId: 'ws.room', sessionId: 'pt.one' });
  for (let i = 0; i < 2; i += 1) {
    const sequence = store.reserve(0);
    store.prepare(sequence, {
      protocolVersion: '0.2.0', projectId: 'ws.room', sessionId: 'pt.one', epochId: 'epoch.demo',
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
    ['refuseSnapshots', 408, null, undefined], ['refuseSnapshots', 429, null, undefined],
    ['refuseSnapshots', 400, 'BLOB_MISSING', 'snapshot_refused'],
    ['refuseBlobs', 413, null, undefined], ['refuseBlobs', 429, null, undefined],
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
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), { roomId: 'ws.room', sessionId: 'pt.one' });
  const manifestOf = (sequence, files) => ({
    protocolVersion: '0.2.0', projectId: 'ws.room', sessionId: 'pt.one', epochId: 'epoch.demo',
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

test('a save whose upload is accepted costs no extra heartbeat', async () => {
  const c = await started({ heartbeatMs: 60_000 });
  try {
    await waitFor(() => c.server.accepted() > 0 && c.server.beats.length > 0, 'started');
    await new Promise((r) => setTimeout(r, 300));
    const beats = c.server.beats.length;
    const accepted = c.server.accepted();
    writeFileSync(path.join(c.root, 'src/ordinary.ts'), 'export const ordinary = 2;\n');
    await waitFor(() => c.server.accepted() > accepted, 'the save is accepted');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(c.server.beats.length, beats);
  } finally { await c.companion.stop(); }
});
