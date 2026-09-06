import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesPattern, parseFilePath, parsePathPattern, patternsOverlap } from '../src/paths.ts';

function pattern(raw: string) {
  const parsed = parsePathPattern(raw);
  assert.equal(parsed.ok, true, 'expected ' + raw + ' to parse');
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.value;
}

test('accepts exact paths and trailing subtree patterns', () => {
  assert.deepEqual(pattern('contracts/account.json').subtree, false);
  assert.deepEqual(pattern('apps/frontend/**').subtree, true);
  assert.deepEqual(pattern('apps/frontend/**').segments, ['apps', 'frontend']);
});

test('rejects unsafe paths with a specific code', () => {
  for (const unsafe of ['/etc/passwd', '../secret', 'apps/../secret', 'C:/win', 'apps\\win', 'apps//x', '']) {
    const parsed = parsePathPattern(unsafe);
    assert.equal(parsed.ok, false, unsafe + ' must be rejected');
    if (parsed.ok) throw new Error('unreachable');
    assert.ok(parsed.code === 'UNSAFE_PATH' || parsed.code === 'EMPTY_PATH', unsafe + ' -> ' + parsed.code);
  }
});

test('rejects wildcard forms the pilot does not support instead of guessing', () => {
  for (const unsupported of ['apps/**/x.ts', 'apps/*.ts', '**']) {
    const parsed = parsePathPattern(unsupported);
    assert.equal(parsed.ok, false, unsupported + ' must be rejected');
    if (parsed.ok) throw new Error('unreachable');
    assert.equal(parsed.code, 'UNSUPPORTED_PATTERN');
  }
});

test('observed file paths never carry wildcards', () => {
  const parsed = parseFilePath('apps/frontend/**');
  assert.equal(parsed.ok, false);
  if (parsed.ok) throw new Error('unreachable');
  assert.equal(parsed.code, 'UNSUPPORTED_PATTERN');
  assert.equal(parseFilePath('apps/frontend/form.ts').ok, true);
});

test('subtree patterns match their own prefix and descendants only', () => {
  const subtree = pattern('apps/frontend/**');
  assert.equal(matchesPattern(subtree, pattern('apps/frontend/account/form.ts')), true);
  assert.equal(matchesPattern(subtree, pattern('apps/frontend')), true);
  assert.equal(matchesPattern(subtree, pattern('apps/frontendish/form.ts')), false);
  assert.equal(matchesPattern(subtree, pattern('apps/backend/api.ts')), false);
});

test('exact patterns match only the identical path', () => {
  const exact = pattern('contracts/account.json');
  assert.equal(matchesPattern(exact, pattern('contracts/account.json')), true);
  assert.equal(matchesPattern(exact, pattern('contracts/account.json.bak')), false);
});

test('disjoint declared scopes do not overlap', () => {
  assert.equal(patternsOverlap(pattern('apps/frontend/**'), pattern('apps/backend/**')), false);
  assert.equal(patternsOverlap(pattern('contracts/account.json'), pattern('contracts/billing.json')), false);
  assert.equal(patternsOverlap(pattern('apps/frontend/**'), pattern('apps/backend/api.ts')), false);
});

test('nested and identical declared scopes overlap in both directions', () => {
  assert.equal(patternsOverlap(pattern('apps/**'), pattern('apps/backend/**')), true);
  assert.equal(patternsOverlap(pattern('apps/backend/**'), pattern('apps/**')), true);
  assert.equal(patternsOverlap(pattern('apps/frontend/**'), pattern('apps/frontend/form.ts')), true);
  assert.equal(patternsOverlap(pattern('apps/frontend/form.ts'), pattern('apps/frontend/**')), true);
  assert.equal(patternsOverlap(pattern('contracts/account.json'), pattern('contracts/account.json')), true);
});
