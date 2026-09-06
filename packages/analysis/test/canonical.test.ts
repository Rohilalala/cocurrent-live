import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CanonicalError, canonicalJson, findingId, sha256Hex } from '../src/canonical.js';

const FINDING_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

test('object keys are sorted recursively and array order is preserved', () => {
  const left = canonicalJson({ b: 1, a: { d: [3, 1, 2], c: true } });
  const right = canonicalJson({ a: { c: true, d: [3, 1, 2] }, b: 1 });
  assert.equal(left, right);
  assert.equal(left, '{"a":{"c":true,"d":[3,1,2]},"b":1}');
});

test('canonical text is whitespace free and encodes unicode as UTF-8, not escapes', () => {
  const text = canonicalJson({ 'path/é': 'grün' });
  assert.equal(text.includes(' '), false);
  const escapePrefix = String.fromCharCode(92) + 'u';
  assert.equal(text.includes(escapePrefix), false, 'non-ASCII stays literal; cross-language parity is an FND-01 gate');
  assert.equal(text, '{"path/é":"grün"}');
  assert.equal(sha256Hex(text), sha256Hex(canonicalJson({ 'path/é': 'grün' })));
});

test('non-integer numbers are refused instead of hashed unreproducibly', () => {
  // The encoder is now the shared one, so an unhashable value raises the shared
  // CanonicalJsonError. `CanonicalError` remains this package's own error for an
  // unsupported finding prefix, which the next case still asserts.
  assert.throws(() => canonicalJson({ ratio: 0.1 }), /only integer numbers may be hashed/);
  assert.throws(() => canonicalJson({ big: Number.MAX_VALUE }), /integer outside the safe range/);
  assert.equal(canonicalJson({ count: 7 }), '{"count":7}');
});

test('finding identifiers are stable, order independent and protocol shaped', () => {
  const first = findingId('scope.overlap', { sessions: ['s1', 's2'], pairs: ['a vs b'] });
  const second = findingId('scope.overlap', { pairs: ['a vs b'], sessions: ['s1', 's2'] });
  assert.equal(first, second);
  assert.match(first, FINDING_ID_PATTERN);
  assert.ok(first.length <= 96);
  assert.notEqual(first, findingId('scope.overlap', { sessions: ['s1', 's3'], pairs: ['a vs b'] }));
});

test('a finding prefix must itself be a bounded identifier', () => {
  assert.throws(() => findingId('scope overlap', { x: 1 }), CanonicalError);
  assert.throws(() => findingId('1scope', { x: 1 }), CanonicalError);
});
