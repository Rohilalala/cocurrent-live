import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTransport } from '../transport.mjs';

test('the transport refuses an address the credential may not go to, whoever calls it', () => {
  for (const origin of ['http://example.test', 'https://a@example.test', 'http://localhost:1', 'https://example.test/x']) {
    assert.throws(() => createTransport({ origin, credential: 'k' }), { code: 'INVALID_ORIGIN' }, origin);
  }
  createTransport({ origin: 'https://example.test', credential: 'k' });
});
