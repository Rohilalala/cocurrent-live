// Batch-reader boundaries for the general materializer.
//
// The batching target is an internal chunking decision. It must never become a
// limit the CALLER did not ask for: a blob the caller's own limits permit has to
// materialize with exact bytes even when it is larger than that target.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createBareStore, writeBlob, treeRecord, writeTree } from './tree-crafting.mjs';
import * as materialize from './materialize-tree.ts';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function scenario() {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc-sr-a2-batch-')));
  return { scratch, store: createBareStore(path.join(scratch, 'store.git')) };
}

/** Bytes that are genuinely binary: NUL, LF, and invalid UTF-8 sequences. */
function binaryPayload(totalBytes) {
  const unit = Buffer.from([0x00, 0xff, 0x0a, 0xfe, 0x41, 0x0a, 0x80, 0xc3]);
  return Buffer.concat(Array.from({ length: Math.ceil(totalBytes / unit.length) }, () => unit), totalBytes);
}

describe('the batching target is not a caller limit', () => {
  test('a permitted blob LARGER than the batching target materializes with exact bytes', () => {
    const s = scenario();
    try {
      // 12 MiB, above the 8 MiB batching target and below the caller's 16 MiB.
      const payload = binaryPayload(12 * 1024 * 1024);
      const oid = writeBlob(s.store, payload);
      const tree = writeTree(s.store, [treeRecord('100644', 'big.bin', oid)]);
      const parent = path.join(s.scratch, 'out');
      mkdirSync(parent, { recursive: true });

      const result = materialize.materializeTree({
        store: s.store, tree, destinationParent: parent, destinationName: 'dest',
        limits: { maxFiles: 16, maxFileBytes: 16 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024 },
      });

      assert.equal(result.fileCount, 1);
      const written = readFileSync(path.join(result.destination, 'big.bin'));
      assert.equal(written.byteLength, payload.byteLength, 'exact length');
      assert.equal(sha256(written), sha256(payload), 'exact bytes, including NUL, LF and invalid UTF-8');
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('many objects spanning SEVERAL chunks all materialize with exact bytes', () => {
    const s = scenario();
    try {
      // Each blob is a little over 1 MiB, so the set crosses the byte budget
      // several times rather than fitting in one chunk.
      const records = [];
      const expected = new Map();
      for (let i = 0; i < 12; i += 1) {
        const payload = Buffer.concat([binaryPayload(1024 * 1024), Buffer.from(`#${i}\n`)]);
        const oid = writeBlob(s.store, payload);
        records.push(treeRecord('100644', `f${String(i).padStart(2, '0')}.bin`, oid));
        expected.set(`f${String(i).padStart(2, '0')}.bin`, payload);
      }
      const tree = writeTree(s.store, records);
      const parent = path.join(s.scratch, 'out');
      mkdirSync(parent, { recursive: true });

      const result = materialize.materializeTree({
        store: s.store, tree, destinationParent: parent, destinationName: 'dest',
        limits: { maxFiles: 64, maxFileBytes: 4 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 },
      });
      assert.equal(result.fileCount, expected.size);
      for (const [name, payload] of expected) {
        assert.equal(sha256(readFileSync(path.join(result.destination, name))), sha256(payload), name);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('ONE object referenced at several paths is written to each of them', () => {
    const s = scenario();
    try {
      // The batch echoes one record per requested line, so a repeated object id
      // must not collapse into a single write.
      const payload = binaryPayload(64 * 1024);
      const oid = writeBlob(s.store, payload);
      const names = ['a.bin', 'b.bin', 'c.bin'];
      const tree = writeTree(s.store, names.map((n) => treeRecord('100644', n, oid)));
      const parent = path.join(s.scratch, 'out');
      mkdirSync(parent, { recursive: true });

      const result = materialize.materializeTree({
        store: s.store, tree, destinationParent: parent, destinationName: 'dest',
        limits: { maxFiles: 16, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 24 },
      });
      assert.equal(result.fileCount, names.length);
      for (const n of names) {
        assert.equal(sha256(readFileSync(path.join(result.destination, n))), sha256(payload), n);
      }
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });

  test('a blob OVER the caller limit is still refused before the destination exists', () => {
    const s = scenario();
    try {
      const payload = binaryPayload(3 * 1024 * 1024);
      const oid = writeBlob(s.store, payload);
      const tree = writeTree(s.store, [treeRecord('100644', 'too-big.bin', oid)]);
      const parent = path.join(s.scratch, 'out');
      mkdirSync(parent, { recursive: true });

      assert.throws(() => materialize.materializeTree({
        store: s.store, tree, destinationParent: parent, destinationName: 'dest',
        limits: { maxFiles: 16, maxFileBytes: 1024 * 1024, maxTotalBytes: 1 << 24 },
      }), (error) => {
        assert.equal(error.code, 'file_too_large', `unexpected code ${error.code}`);
        assert.ok(error.partialDirectory == null, 'nothing may be created for a refused plan');
        return true;
      });
    } finally { rmSync(s.scratch, { recursive: true, force: true }); }
  });
});
