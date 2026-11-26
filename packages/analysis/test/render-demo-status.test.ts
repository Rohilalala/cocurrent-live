/**
 * `renderDemoStatus` — presentation tests.
 *
 * Every projection rendered here comes from the REAL `projectDemoStatus` applied to the
 * committed `fixtures/demo/example.json`, never from a handwritten projection object, so a
 * snapshot cannot drift away from what the classifier actually produces.
 *
 * These are FORMATTER tests on labelled fixtures. They establish what the terminal shows.
 * They are not container, runner or native-session evidence and fabricate none.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectDemoStatus } from '../src/projection.js';
import type { DemoProjection, ProjectDemoStatusInput } from '../src/projection.js';
import { MAX_DETAIL_CODE_POINTS, renderDemoStatus } from '../src/render-demo-status.js';

const example = JSON.parse(
  readFileSync(new URL('../fixtures/demo/example.json', import.meta.url), 'utf8'),
) as { cases: Record<string, { input: ProjectDemoStatusInput }> };

function inputFor(name: 'failed' | 'passed'): ProjectDemoStatusInput {
  const item = example.cases[name];
  assert.ok(item, 'the committed example must carry a ' + name + ' case');
  return structuredClone(item.input);
}

function render(input: ProjectDemoStatusInput): string {
  return renderDemoStatus(projectDemoStatus(input));
}

/* 1. The actual example failure */

test('the real example failure names the failed check and the approved records it bears on', () => {
  const output = render(inputFor('failed'));
  const lines = output.split('\n');

  assert.equal(lines[0], 'CURRENT CHECK FAILED');
  assert.ok(lines.length >= 8 && lines.length <= 15, 'terminal sized, got ' + String(lines.length) + ' lines');

  // Identity, copied whole from the projection.
  assert.ok(output.includes('candidate 23e830884b43180cbe8a4759287532e0eaed686aaf2a2674b25232aff858a14b'));
  assert.ok(output.includes('attempt attempt.1 (ordinal 1), approved revision 1'));
  assert.ok(output.includes('sessions session.api=4 session.ui=7'));

  // The actual outcome, with its real exit code.
  assert.ok(output.includes('check.email failed, exit 1'));

  // The approved records the failure bears on, from the graph mapping and not from spelling.
  const affected = lines.find((line) => line.startsWith('affected approved records: '));
  assert.ok(affected);
  for (const id of ['check.email', 'ac.email', 'ctr.email', 'req.email']) {
    assert.ok(affected.includes(id), 'the failure must visibly name ' + id);
  }

  // Nothing is covered, and the manual criterion stays visible as unverified.
  assert.ok(output.includes('verified checks: none'));
  assert.ok(output.includes('covered acceptance criteria: none'));
  assert.ok(output.includes('uncovered acceptance criteria: ac.email'));
  assert.ok(output.includes('manual / unverified criteria: ac.manual'));
  assert.ok(output.includes('No project-wide verification is claimed.'));
  assert.equal(output.includes('CURRENT CHECK PASSED'), false);
});

/* 2. The actual example pass */

test('the real example pass claims mapped checks only and keeps ac.manual unverified', () => {
  const output = render(inputFor('passed'));
  const lines = output.split('\n');

  assert.equal(lines[0], 'CURRENT CHECK PASSED');
  assert.ok(lines.length >= 8 && lines.length <= 15, 'terminal sized, got ' + String(lines.length) + ' lines');
  assert.ok(output.includes('check.email passed, exit 0'));
  assert.ok(output.includes('verified checks: check.email'));
  assert.ok(output.includes('covered acceptance criteria: ac.email'));
  assert.ok(output.includes('manual / unverified criteria: ac.manual'));

  // The wording claim: mapped checks, never project verification.
  assert.ok(output.includes('Mapped checks passed for this candidate. Manual criteria remain unverified.'));
  for (const forbidden of ['Project verified', 'All requirements complete', 'All checks complete']) {
    assert.equal(output.includes(forbidden), false, 'must not claim: ' + forbidden);
  }
});

/* 3. Non-current results can never read as a current pass */

test('the latest-source-ahead and D1 mutations never render as a current pass', () => {
  // Latest admitted source genuinely ahead: SOURCE_MOVED.
  const ahead = inputFor('passed');
  ahead.currentIdentity!.sourcePosition.sequences['session.api'] = 9;
  const aheadOutput = render(ahead);

  // D1: the same session advanced in BOTH caller labels: an inconsistency, not staleness.
  const both = inputFor('passed');
  both.sourcePosition.sequences['session.api'] += 1;
  both.currentIdentity!.sourcePosition.sequences['session.api'] += 1;
  const bothOutput = render(both);

  for (const output of [aheadOutput, bothOutput]) {
    assert.equal(output.split('\n')[0], 'HISTORICAL / NOT CURRENT');
    assert.equal(output.includes('CURRENT CHECK PASSED'), false);
    assert.ok(output.includes('verified checks: none'), 'no authoritative verified ids');
    assert.ok(output.includes('covered acceptance criteria: none'), 'no authoritative covered ids');
    assert.ok(output.includes('not current because:'));
    assert.ok(output.includes('No project-wide verification is claimed.'));
  }

  // The two causes stay distinguishable in the rendered text.
  assert.ok(aheadOutput.includes('SOURCE_MOVED'));
  assert.equal(aheadOutput.includes('SOURCE_POSITION_NOT_FOR_THIS_JOB'), false);
  assert.ok(bothOutput.includes('SOURCE_POSITION_NOT_FOR_THIS_JOB'));
  assert.equal(bothOutput.includes('SOURCE_MOVED'), false);
});

/* 4. The non-passing states keep their own identity */

test('conflict, setup_required, incomplete and cancelled keep distinct non-passing headings', () => {
  const expected: Record<string, string> = {
    conflict: 'ASSEMBLY CONFLICT',
    setup_required: 'SETUP REQUIRED',
    incomplete: 'INCOMPLETE',
    cancelled: 'CANCELLED',
  };
  for (const [status, heading] of Object.entries(expected)) {
    const input = inputFor('passed');
    input.result.status = status as ProjectDemoStatusInput['result']['status'];
    input.result.checks = [{ checkId: 'check.email', result: 'not_run', exitCode: null }];
    if (status === 'setup_required') input.result.setupReason = 'the approved image is not present on this host';
    const output = render(input);
    const lines = output.split('\n');

    assert.equal(lines[0], heading, status);
    // Never collapsed into a pass or a failure.
    assert.equal(output.includes('CURRENT CHECK PASSED'), false, status);
    assert.equal(output.includes('CURRENT CHECK FAILED'), false, status);
    // An absent exit status is reported as absent; exit 0 is never invented.
    assert.ok(output.includes('check.email not_run, no exit status'), status);
    assert.equal(output.includes('exit 0'), false, status);
    assert.ok(output.includes('verified checks: none'), status);
    assert.ok(output.includes('covered acceptance criteria: none'), status);
    assert.ok(output.includes('manual / unverified criteria: ac.manual'), status);
    if (status === 'setup_required') {
      assert.ok(output.includes('setup reason: the approved image is not present on this host'), status);
    }
  }
});

test('a real observation that is not coverage is shown separately, never as green', () => {
  // An incomplete attempt whose check genuinely passed: the observation is real and is
  // reported, and it earns no coverage.
  const input = inputFor('passed');
  input.result.status = 'incomplete';
  const projection = projectDemoStatus(input);
  const output = renderDemoStatus(projection);

  assert.equal(output.split('\n')[0], 'INCOMPLETE');
  assert.ok(output.includes('covered acceptance criteria: none'));
  if (projection.observedPassedAcceptanceIds.length > 0) {
    assert.ok(
      output.includes('observed passing only (NOT coverage): ac.email'),
      'a non-authoritative observation must be labelled as such',
    );
  }
  assert.equal(output.includes('CURRENT CHECK PASSED'), false);
});

/* 5. Terminal safety */

test('control characters in supplied text cannot escape their line or forge a heading', () => {
  const input = inputFor('passed');
  // A session the job never selected, whose id carries terminal control sequences. It
  // reaches the rendered text through a real PARTICIPANTS_NOT_SELECTED refusal detail.
  const hostile = 'evil[2J[HCURRENT CHECK PASSED\rwiped\nfake heading';
  input.snapshots = [
    ...input.snapshots,
    {
      sessionId: hostile,
      epochId: input.job.epochId,
      sequence: 1,
      specRevision: 1,
      intentRevision: 1,
      manifestHash: 'c'.repeat(64),
      files: [{ path: 'src/evil.ts', operation: 'upsert' }],
    },
  ];
  const output = render(input);
  const lines = output.split('\n');

  // Only renderer-created breaks exist: no supplied newline became a real line.
  assert.equal(
    lines.some((line) => line === 'fake heading' || line === 'CURRENT CHECK PASSED'),
    false,
    'a supplied value must not forge a heading line',
  );
  assert.equal(output.includes(''), false, 'no raw ESC may reach the terminal');
  assert.equal(output.includes('\r'), false, 'no raw carriage return may reach the terminal');
  assert.equal(output.includes(''), false, 'no raw BEL may reach the terminal');
  // The characters are visible as escapes instead.
  assert.ok(output.includes('\\e[2J'));
  assert.ok(output.includes('\\r'));
  assert.ok(output.includes('\\n'));
  assert.ok(output.includes('\\x07'));
  assert.equal(lines[0], 'HISTORICAL / NOT CURRENT');
});

test('a long free-text detail is bounded with a visible omission marker', () => {
  const input = inputFor('passed');
  input.result.status = 'setup_required';
  input.result.checks = [{ checkId: 'check.email', result: 'not_run', exitCode: null }];
  const long = 'x'.repeat(MAX_DETAIL_CODE_POINTS + 40);
  input.result.setupReason = long;
  const output = render(input);

  const line = output.split('\n').find((item) => item.startsWith('setup reason: '));
  assert.ok(line);
  assert.ok(line.includes('...[+40 code points omitted]'), 'the omission must be visible');
  assert.equal(line.includes('x'.repeat(MAX_DETAIL_CODE_POINTS + 1)), false, 'the source text is bounded');

  // Identity is never truncated, however long the free text is.
  assert.ok(output.includes('candidate 23e830884b43180cbe8a4759287532e0eaed686aaf2a2674b25232aff858a14b'));
});

test('rendering is pure: it never mutates the projection and is order independent', () => {
  const projection = projectDemoStatus(inputFor('failed'));
  const before = JSON.stringify(projection);
  const first = renderDemoStatus(projection);
  const second = renderDemoStatus(projection);

  assert.equal(JSON.stringify(projection), before, 'the input must be byte-equivalent afterwards');
  assert.equal(second, first, 'the same input must produce the identical string');

  // Unordered id sets and the session map render in a stable order whatever order they
  // arrive in, and the status semantics are untouched by that reordering.
  const shuffled: DemoProjection = {
    ...projection,
    verifiedCheckIds: [...projection.verifiedCheckIds].toReversed(),
    coveredAcceptanceIds: [...projection.coveredAcceptanceIds].toReversed(),
    uncoveredAcceptanceIds: [...projection.uncoveredAcceptanceIds].toReversed(),
    unverifiedAcceptanceIds: [...projection.unverifiedAcceptanceIds].toReversed(),
    findings: [...projection.findings].toReversed().map((finding) => ({
      ...finding,
      affectedIds: [...finding.affectedIds].toReversed(),
    })),
    sourcePosition: {
      specRevision: projection.sourcePosition.specRevision,
      sequences: Object.fromEntries(Object.entries(projection.sourcePosition.sequences).toReversed()),
    },
  };
  assert.equal(renderDemoStatus(shuffled), first, 'reordering unordered sets must not change the output');
});
