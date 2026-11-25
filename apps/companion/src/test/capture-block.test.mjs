// Whether the latest capture reached the server, reported on the heartbeat as `captureBlocked`
// (a reason code only). The state machine, its pin to the wire enum, and the real heartbeat body a
// companion sends over a fixture worktree whose capture is refused and then recovers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { UNSUPPORTED_REASONS } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture } from '../../proof/lib/fixture.mjs';
import { createCaptureBlock } from '../capture-block.mjs';
import { runCompanion } from '../companion.mjs';

const ineligible = (...unsupported) => Object.assign(new Error('capture is not eligible'), {
  code: 'overlay_ineligible', unsupported, refusals: [],
});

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
  block.blobRefused();
  assert.equal(block.reason, 'blob_refused');
  block.accepted(6);
  assert.equal(block.reason, 'blob_refused', 'the refused upload never cleared it');
  block.unchanged();
  assert.equal(block.reason, null, 'saved source equal to the last accepted manifest is current');
});

test('the reason is a code from the wire enum: UNSUPPORTED_REASONS plus blob_refused', () => {
  const schema = JSON.parse(readFileSync(new URL('../../../../specs/protocol.schema.json', import.meta.url), 'utf8'));
  const wire = schema.$defs.CaptureBlockedReason.enum;
  assert.deepEqual(wire.toSorted(), [...UNSUPPORTED_REASONS, 'blob_refused'].toSorted());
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

/** A stand-in server: answers every companion route and records the heartbeat bodies. */
function fakeServer(fixture, { refuseBlobs = false } = {}) {
  const beats = [];
  let sequence = 0;
  const fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.replace('/pilot/v1', '');
    if (route.endsWith('/snapshots/latest')) {
      return reply({
        sessionId: 'pt.one', participantState: 'active', epochId: 'epoch.demo',
        baseCommit: fixture.baseCommit, specRevision: 1, intentSpecRevision: 1, intentRevision: 1,
        sequence,
      });
    }
    if (route === '/participants/heartbeat') {
      beats.push(init.body);
      return reply({ observedAt: new Date().toISOString() });
    }
    if (route.includes('/blobs/')) {
      if (!refuseBlobs) return reply({ stored: 'written' });
      const refusal = { code: 'INVALID_INPUT', message: 'refused', details: ['BLOB_CREDENTIAL_REFUSED'] };
      return new Response(JSON.stringify({ ok: false, error: refusal }), { status: 400 });
    }
    if (route.endsWith('/snapshots')) {
      const manifest = JSON.parse(init.body);
      sequence = manifest.sequence;
      return reply({ status: 'accepted', sequence, manifestHash: manifest.manifestHash, replayed: false });
    }
    if (route.includes('/events')) {
      return reply({ items: [], nextCursor: 0, hasMore: false, resetRequired: false, headSequence: 0 });
    }
    return reply({ throughSeq: 0 });
  };
  return { beats, fetchImpl, accepted: () => sequence };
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
