// transport.sqlite rules, offline: numbers are never reused, a prepared manifest survives a
// restart for byte-for-byte resending, an unprepared reservation is abandoned, and an event page
// and its cursor commit together.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { StoreError, openTransportStore } from '../store.mjs';

const identity = { roomId: 'ws.room', sessionId: 'pt.one' };
const fresh = () => path.join(mkdtempSync(path.join(tmpdir(), 'cc-store-')), 'transport.sqlite');
const manifest = (sequence, hash) => ({ sequence, manifestHash: hash, files: [] });

test('reservations never reuse a number, across the server floor, abandonment and restarts', () => {
  const file = fresh();
  let store = openTransportStore(file, identity);
  assert.equal(store.reserve(0), 1);
  store.prepare(1, manifest(1, 'a'.repeat(64)));
  store.settle(1, 'accepted', { replayed: false });
  assert.equal(store.reserve(5), 6, 'the server floor wins when it is ahead');
  store.abandon(6);
  assert.equal(store.reserve(0), 7, 'an abandoned number stays used');
  const crashed = store.reserve(0);
  store.prepare(crashed, manifest(crashed, 'b'.repeat(64)));
  const unprepared = store.reserve(0);
  store.close();

  // Restart: the prepared manifest is still there to resend; the unprepared one is abandoned.
  store = openTransportStore(file, identity);
  store.abandonUnprepared();
  assert.deepEqual(store.pending().map((p) => [p.sequence, p.manifest.manifestHash]), [[crashed, 'b'.repeat(64)]]);
  assert.equal(store.rows().find((r) => r.sequence === unprepared).state, 'abandoned');
  assert.equal(store.reserve(0), unprepared + 1);
  assert.throws(() => store.prepare(crashed, manifest(crashed, 'c'.repeat(64))), StoreError);
  store.close();
});

test('a store belongs to one participant: a rejoin gets its own file, another room is refused', () => {
  const file = fresh();
  const first = openTransportStore(file, identity);
  const sequence = first.reserve(40);
  first.close();
  // The same room, a new participant (the member rejoined): a fresh store beside the old one.
  const again = openTransportStore(file, { ...identity, sessionId: 'pt.other' });
  assert.deepEqual(again.rows(), []);
  again.reserve(0);
  again.close();
  // The old one is untouched, and the new one is found again.
  const old = openTransportStore(file, identity);
  assert.deepEqual(old.rows().map((r) => r.sequence), [sequence]);
  old.close();
  const found = openTransportStore(file, { ...identity, sessionId: 'pt.other' });
  assert.equal(found.rows().length, 1);
  found.close();
  assert.throws(() => openTransportStore(file, { ...identity, roomId: 'ws.other' }),
    (error) => error.code === 'STORE_BINDING_MISMATCH' && /another roomId; move it aside \(do not delete it\)/.test(error.message));
});

test('an event page and the cursor commit together; the receipt mark is separate', () => {
  const store = openTransportStore(fresh(), identity);
  store.persistPage([{ sequence: 1 }, { sequence: 2 }], 2);
  store.persistPage([{ sequence: 2 }, { sequence: 3 }], 3);
  assert.equal(store.inboxCount(), 3);
  assert.deepEqual(store.cursor(), { throughSeq: 3, reported: 0 });
  store.markReported(3);
  store.persistPage([], 2);
  assert.deepEqual(store.cursor(), { throughSeq: 3, reported: 3 }, 'the cursor never moves back');
  store.resetCursor(10);
  assert.deepEqual(store.cursor(), { throughSeq: 10, reported: 3 });
  store.close();
});
