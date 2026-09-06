/**
 * Manifest identity: identical files, distinct sessions, distinct hashes.
 *
 * docs/SNAPSHOTS.md hashes the whole canonical manifest excluding only `manifestHash`, and
 * that pre-image includes `sessionId`. Two sessions saving byte identical files therefore
 * produce different manifest hashes, so a candidate holding both satisfies
 * `Candidate.snapshotHashes` `uniqueItems`. This vector is the executed evidence for the
 * withdrawal of the earlier, incorrect schema request.
 *
 * Scope: a hashing reference check only. packages/analysis implements no snapshot admission,
 * no ingress manifest verification and no upstream rejection; those belong to apps/companion
 * and apps/server.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { canonicalJson, sha256Hex } from '../src/canonical.js';
import type { CanonicalValue } from '../src/canonical.js';

type Manifest = {
  label: string;
  sessionId: string;
  expectedManifestHash: string;
  preImage: CanonicalValue & { sessionId: string; files: CanonicalValue };
};

const vector = JSON.parse(readFileSync(new URL('../fixtures/manifest-identity/vector.json', import.meta.url), 'utf8')) as {
  vectorId: string;
  fileBytes: { sha256: string };
  manifests: Manifest[];
  negativeControl: { description: string };
};

const [A, B] = vector.manifests;

/**
 * Test-only reference calculation, independent of src/canonical.ts: sorted keys, no
 * whitespace, UTF-8. It exists so the vector is not proved only by the code it checks.
 */
const canonical = (input: unknown): string => {
  if (input === null) return 'null';
  if (typeof input === 'boolean') return input ? 'true' : 'false';
  if (typeof input === 'number') {
    assert.ok(Number.isSafeInteger(input), 'the vector contains only safe integers');
    return String(input);
  }
  if (typeof input === 'string') return JSON.stringify(input);
  if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']';
  const record = input as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .toSorted()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') +
    '}'
  );
};

function referenceHash(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

/** The manifest pre-image with sessionId removed, to isolate what actually differs. */
function withoutSession(manifest: Manifest): Record<string, unknown> {
  const copy = { ...(manifest.preImage as unknown as Record<string, unknown>) };
  delete copy.sessionId;
  return copy;
}

test('the two manifests differ only in sessionId and carry identical files', () => {
  assert.deepEqual(A.preImage.files, B.preImage.files, 'the files arrays are deeply equal');
  assert.notEqual(A.sessionId, B.sessionId);
  assert.equal(A.preImage.sessionId, 'session.api');
  assert.equal(B.preImage.sessionId, 'session.ui');
  assert.deepEqual(withoutSession(A), withoutSession(B), 'nothing but sessionId differs');
});

test('each pre-image hashes to its exact recorded manifestHash', () => {
  assert.equal(sha256Hex(canonicalJson(A.preImage)), A.expectedManifestHash);
  assert.equal(sha256Hex(canonicalJson(B.preImage)), B.expectedManifestHash);
  assert.equal(A.expectedManifestHash, '0a4b7c784d820f80bfc344b8a7db50b93367b23959ea1aff77b5e08007bdb855');
  assert.equal(B.expectedManifestHash, 'cbd62d1f704e4860d5b47ea097637bfe396905c9d38456cef912fe428e2c56ad');
});

test('an independent reference calculation agrees with the package hashing', () => {
  assert.equal(referenceHash(A.preImage), A.expectedManifestHash);
  assert.equal(referenceHash(B.preImage), B.expectedManifestHash);
  assert.equal(sha256Hex('hello\n'), vector.fileBytes.sha256, 'the declared blob digest is the real one');
});

test('identical files from distinct sessions still produce distinct manifest hashes', () => {
  assert.notEqual(A.expectedManifestHash, B.expectedManifestHash);
  const candidateHashes = [A.expectedManifestHash, B.expectedManifestHash];
  assert.equal(
    new Set(candidateHashes).size,
    candidateHashes.length,
    'a candidate holding both satisfies Candidate.snapshotHashes uniqueItems',
  );
});

test('negative control: copying one digest onto the other manifest fails the hash assertion', () => {
  const tampered: Manifest = { ...B, expectedManifestHash: A.expectedManifestHash };
  assert.throws(
    () => assert.equal(referenceHash(tampered.preImage), tampered.expectedManifestHash),
    /AssertionError/,
    'the reference hash-equality assertion must reject the copied digest',
  );
  assert.notEqual(referenceHash(tampered.preImage), tampered.expectedManifestHash);
});
