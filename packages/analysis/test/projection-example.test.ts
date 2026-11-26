/**
 * The published literal example must stay exactly what the code produces.
 *
 * `fixtures/demo/example.json` is what C1 wires against. If it were documentation only it
 * could drift silently, so this test re-runs `projectDemoStatus` on the committed input and
 * requires the committed output byte for byte.
 *
 * The identity values in that file are synthetic demo fixtures standing in for facts a
 * server would have persisted. The check outcomes are the real trusted-check vocabulary.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectDemoStatus } from '../src/projection.js';
import type { DemoProjection, ProjectDemoStatusInput } from '../src/projection.js';

type Example = {
  exportPath: string;
  candidateDigest: string;
  checkProfileDigest: string;
  cases: Record<string, { input: ProjectDemoStatusInput; output: DemoProjection }>;
};

const example = JSON.parse(
  readFileSync(new URL('../fixtures/demo/example.json', import.meta.url), 'utf8'),
) as Example;

test('the published example names the exact export path callers use', () => {
  assert.equal(example.exportPath, "import { projectDemoStatus } from '@cocurrent/analysis'");
  assert.equal(example.checkProfileDigest, '0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387');
  assert.deepEqual(Object.keys(example.cases).toSorted(), ['failed', 'passed']);
});

for (const [name, item] of Object.entries(example.cases)) {
  test('the published ' + name + ' example reproduces exactly', () => {
    const produced = projectDemoStatus(item.input);
    assert.deepEqual(JSON.parse(JSON.stringify(produced)) as unknown, item.output);
  });
}

test('the published failed example carries the full approved-relationship closure', () => {
  const failed = example.cases.failed;
  assert.ok(failed);
  assert.equal(failed.output.state, 'current_failed');
  assert.equal(failed.output.current, true);
  const failure = failed.output.findings.find((finding) => finding.category === 'test');
  assert.ok(failure);
  for (const id of ['check.email', 'ac.email', 'ctr.email', 'req.email']) {
    assert.ok(failure.affectedIds.includes(id), 'the published example must name ' + id);
  }
  assert.deepEqual(failed.output.coveredAcceptanceIds, []);
  assert.deepEqual(failed.output.unverifiedAcceptanceIds, ['ac.manual']);
});

test('the published passed example covers only ac.email and leaves ac.manual manual', () => {
  const passed = example.cases.passed;
  assert.ok(passed);
  assert.equal(passed.output.state, 'current_passed');
  assert.deepEqual(passed.output.verifiedCheckIds, ['check.email']);
  assert.deepEqual(passed.output.coveredAcceptanceIds, ['ac.email']);
  assert.deepEqual(passed.output.unverifiedAcceptanceIds, ['ac.manual']);
  assert.equal(passed.output.coveredAcceptanceIds.includes('ac.manual'), false);
});
