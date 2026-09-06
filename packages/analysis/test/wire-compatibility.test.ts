/**
 * Every finding this package produces must be a valid protocol Finding.
 *
 * The expectations are read from specs/protocol.schema.json itself, so the package cannot
 * drift from the approved wire object. The checker below covers exactly the JSON Schema
 * keywords used by that definition (type, properties, required, additionalProperties,
 * enum, pattern, minLength, minimum, items, anyOf). It is a bounded structural check, not
 * a JSON Schema implementation; full Ajv validation of every wire object is an FND-01
 * deliverable owned by Aditya.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classify } from '../src/classify.js';
import { approvedGraph, evidenceFor, inputs, jobFor, scope, snapshot } from './helpers.js';

type Schema = Record<string, unknown>;

const PROTOCOL = JSON.parse(
  readFileSync(new URL('../../../specs/protocol.schema.json', import.meta.url), 'utf8'),
) as { $defs: Record<string, Schema> };

const FINDING_SCHEMA = PROTOCOL.$defs.Finding;

function validate(value: unknown, schema: Schema, path: string, errors: string[]): void {
  const anyOf = schema.anyOf;
  if (Array.isArray(anyOf)) {
    const matched = anyOf.some((option) => {
      const nested: string[] = [];
      validate(value, option as Schema, path, nested);
      return nested.length === 0;
    });
    if (!matched) errors.push(path + ': matches no allowed variant');
    return;
  }
  const constant = schema.const;
  if (constant !== undefined && value !== constant) errors.push(path + ': expected constant ' + String(constant));
  const enumeration = schema.enum;
  if (Array.isArray(enumeration) && !enumeration.includes(value)) {
    errors.push(path + ': ' + JSON.stringify(value) + ' is not an allowed value');
    return;
  }
  const type = schema.type;
  if (type === 'null' && value !== null) errors.push(path + ': expected null');
  if (type === 'string') {
    if (typeof value !== 'string') {
      errors.push(path + ': expected string');
      return;
    }
    const pattern = schema.pattern;
    if (typeof pattern === 'string' && !new RegExp(pattern).test(value)) {
      errors.push(path + ': ' + JSON.stringify(value) + ' does not match ' + pattern);
    }
    const minLength = schema.minLength;
    if (typeof minLength === 'number' && value.length < minLength) errors.push(path + ': shorter than minLength');
  }
  if (type === 'integer') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      errors.push(path + ': expected integer');
      return;
    }
    const minimum = schema.minimum;
    if (typeof minimum === 'number' && value < minimum) errors.push(path + ': below minimum');
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(path + ': expected array');
      return;
    }
    const items = schema.items;
    if (items !== undefined) {
      value.forEach((item, index) => validate(item, items as Schema, path + '/' + String(index), errors));
    }
    if (schema.uniqueItems === true) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) errors.push(path + ': duplicate items');
    }
  }
  if (type === 'object' || schema.properties !== undefined) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(path + ': expected object');
      return;
    }
    const object = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    const required = (schema.required ?? []) as string[];
    for (const key of required) {
      if (!(key in object)) errors.push(path + ': missing required property ' + key);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(object)) {
        if (!(key in properties)) errors.push(path + ': unexpected property ' + key);
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in object) validate(object[key], propertySchema, path + '/' + key, errors);
    }
  }
}

test('the approved Finding definition is the one being checked', () => {
  assert.equal(FINDING_SCHEMA.additionalProperties, false);
  assert.deepEqual(FINDING_SCHEMA.required, [
    'id',
    'category',
    'severity',
    'summary',
    'affectedIds',
    'paths',
    'candidateId',
    'revision',
    'evidenceRefs',
    'state',
  ]);
});

test('the structural checker rejects an invalid finding', () => {
  const errors: string[] = [];
  validate({ id: '1bad', category: 'nope' }, FINDING_SCHEMA, '', errors);
  assert.ok(errors.length >= 3, JSON.stringify(errors));
});

test('every finding produced by a rich observation validates against the protocol', () => {
  const scopes = [
    scope('s1', ['task.ui', 'task.missing'], ['apps/frontend/**', 'contracts/account.json']),
    scope('s2', ['task.api'], ['apps/backend/**', 'contracts/account.json']),
  ];
  const snapshots = [
    snapshot('s1', ['apps/frontend/account/form.ts', 'contracts/account.json', 'docs/notes.md']),
    snapshot('s2', ['apps/backend/account/api.ts', 'infra/compose.yaml']),
  ];
  const evidence = evidenceFor(jobFor(snapshots), [
    {
      checkId: 'check.email',
      acceptanceIds: ['ac.email'],
      exitCode: 1,
      result: 'failed',
      evidenceRef: 'runner://candidate/c-wire/check.email/attempt-1',
    },
  ]);
  const result = classify(inputs(scopes, snapshots, [evidence]), approvedGraph());
  assert.ok(result.findings.length >= 6, 'expected a rich finding set, saw ' + String(result.findings.length));
  const errors: string[] = [];
  result.findings.forEach((finding, index) => validate(finding, FINDING_SCHEMA, '/findings/' + String(index), errors));
  assert.deepEqual(errors, []);
});
