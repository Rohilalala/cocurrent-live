/**
 * Positive and negative proof for the approved contract `ctr.email`.
 *
 * The producer and the consumer live in different files, so a textual assembly of both
 * edits is clean. Only the trusted assertion plus the real consumer expose the break.
 * This is a mapped fixture proof; it is not universal semantic detection and it is not
 * the product pipeline. The same check shape has to be executed by apps/runner inside the
 * approved profile before any product claim can be made.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classify } from '../src/classify.ts';
import type { CheckOutcome, GraphNode } from '../src/types.ts';
import { CONTRACT_ID, CONTRACT_TEXT, assertEmailUpdateResponse } from '../fixtures/account/contract.ts';
import { runAccountEmailCheck } from '../fixtures/account/check.ts';
import { updateEmail as compatibleProducer, SOURCE_PATH as PRODUCER_PATH } from '../fixtures/account/producer-compatible.ts';
import { updateEmail as incompatibleProducer } from '../fixtures/account/producer-missing-email.ts';
import { SOURCE_PATH as CONSUMER_PATH } from '../fixtures/account/consumer.ts';
import { approvedGraph, evidenceFor, inputs, scope, snapshot } from './helpers.ts';

const EXPECTATIONS = JSON.parse(
  readFileSync(new URL('../fixtures/account/expectations.json', import.meta.url), 'utf8'),
) as {
  cases: {
    caseId: 'compatible' | 'missing-email';
    expected: { result: string; exitCode: number; violationFields: string[]; consumerErrorCount: number };
  }[];
};

test('the fixture assertion is the approved contract text, not a private restatement', () => {
  const node = approvedGraph().nodes.find((item: GraphNode) => item.id === CONTRACT_ID);
  assert.ok(node, 'ctr.email must exist in the approved graph');
  assert.equal(CONTRACT_TEXT, node.details.contractText);
});

test('producer and consumer are different files, so Git assembly stays clean', () => {
  assert.notEqual(PRODUCER_PATH, CONSUMER_PATH);
  assert.equal(PRODUCER_PATH.startsWith('apps/backend/'), true);
  assert.equal(CONSUMER_PATH.startsWith('apps/frontend/'), true);
});

test('the compatible producer satisfies the contract and the real consumer', () => {
  const run = runAccountEmailCheck('compatible', compatibleProducer);
  assert.deepEqual(run.violations, []);
  assert.deepEqual(run.consumerErrors, []);
  assert.deepEqual(run.rendered, ['Email updated to user@example.com', 'Invalid email; the field stays editable.']);
  assert.equal(run.outcome.result, 'passed');
  assert.equal(run.outcome.exitCode, 0);
});

test('the producer missing the required email field fails for a named reason', () => {
  const run = runAccountEmailCheck('missing-email', incompatibleProducer);
  assert.equal(run.outcome.result, 'failed');
  assert.equal(run.outcome.exitCode, 1);
  assert.equal(run.violations.length, 1);
  assert.equal(run.violations[0].contractId, 'ctr.email');
  assert.equal(run.violations[0].field, 'email');
  assert.equal(run.violations[0].actual, 'absent');
  assert.equal(run.consumerErrors.length, 1);
  assert.match(run.consumerErrors[0], /requires field "email" from ctr\.email/);
});

test('the 422 branch of the approved contract is checked in both directions', () => {
  assert.deepEqual(assertEmailUpdateResponse({ status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } }), []);
  const wrong = assertEmailUpdateResponse({ status: 422, body: { code: 'BAD', field: 'email' } });
  assert.equal(wrong.length, 1);
  assert.equal(wrong[0].field, 'code');
  const unexpectedStatus = assertEmailUpdateResponse({ status: 500, body: {} });
  assert.equal(unexpectedStatus.length, 1);
  assert.match(unexpectedStatus[0].message, /defines only 200 and 422 responses/);
});

test('a non-object body is rejected before any field is read', () => {
  const violations = assertEmailUpdateResponse({ status: 200, body: 'user@example.com' });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].expected, 'JSON object body');
});

test('the recorded expectations match what the fixture check actually does', () => {
  const producers = {
    compatible: compatibleProducer,
    'missing-email': incompatibleProducer,
  };
  for (const expectation of EXPECTATIONS.cases) {
    const run = runAccountEmailCheck(expectation.caseId, producers[expectation.caseId]);
    assert.equal(run.outcome.result, expectation.expected.result, expectation.caseId);
    assert.equal(run.outcome.exitCode, expectation.expected.exitCode, expectation.caseId);
    assert.deepEqual(
      run.violations.map((violation) => violation.field),
      expectation.expected.violationFields,
      expectation.caseId,
    );
    assert.equal(run.consumerErrors.length, expectation.expected.consumerErrorCount, expectation.caseId);
  }
});

test('the failed fixture outcome becomes a blocking finding for the mapped acceptance', () => {
  const run = runAccountEmailCheck('missing-email', incompatibleProducer);
  const outcomes: CheckOutcome[] = [run.outcome];
  const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/backend/**'])];
  const snapshots = [snapshot('s1', [CONSUMER_PATH]), snapshot('s2', [PRODUCER_PATH])];
  const result = classify(inputs(scopes, snapshots, [evidenceFor('c-fixture', snapshots, outcomes)]), approvedGraph());

  assert.deepEqual(
    result.findings.filter((finding) => finding.id.startsWith('scope.overlap.')),
    [],
    'the two sessions never declared the same paths',
  );
  const failure = result.findings.find((finding) => finding.category === 'test');
  assert.ok(failure);
  assert.equal(failure.severity, 'blocking');
  assert.deepEqual(failure.affectedIds, ['ac.email', 'check.email']);
  assert.deepEqual(failure.evidenceRefs, ['fixture://packages/analysis/fixtures/account/missing-email#check.email']);
  assert.equal(failure.candidateId, 'c-fixture');
  assert.deepEqual(result.verifiedCheckIds, []);
});

test('the same sources with the compatible producer report no failure', () => {
  const run = runAccountEmailCheck('compatible', compatibleProducer);
  const scopes = [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/backend/**'])];
  const snapshots = [snapshot('s1', [CONSUMER_PATH]), snapshot('s2', [PRODUCER_PATH])];
  const result = classify(
    inputs(scopes, snapshots, [evidenceFor('c-fixture-ok', snapshots, [run.outcome])]),
    approvedGraph(),
  );
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.verifiedCheckIds, ['check.email']);
});
