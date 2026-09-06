/**
 * CTX-01 first-milestone tests: graph validation cases and mandatory context
 * selection. Run from the repository root with:
 *
 *   node --test packages/context/test/context.test.ts
 *
 * Node's built-in test runner and type stripping are used deliberately: the
 * pnpm/Vitest toolchain is an FND-01 deliverable owned by Aditya, and adding a
 * competing root manifest here would conflict with it. These tests do the file
 * I/O; the package under test stays pure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildContext,
  canonicalJson,
  parseProposal,
  pathsRelated,
  rankOptionalCandidates,
  RELATION_RULES,
  validateProposal,
} from '../src/index.ts';
import type { RequirementsGraph, SourceManifest } from '../src/types.ts';

const ROOT = join(import.meta.dirname, '../../..');

function readJson(relativePath: string): unknown {
  return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf8'));
}

const INDEX = readJson('fixtures/graphs/INDEX.json') as {
  valid: { file: string; description: string }[];
  invalid: { file: string; expectedCodes: string[]; description: string }[];
  source: { id: string; path: string; anchors: string[] };
};

const EXAMPLE = readJson('specs/examples/requirements.json') as RequirementsGraph;
const GLOBAL_GRAPH = readJson('fixtures/graphs/valid-account-global.json') as RequirementsGraph;

/** The prepare step supplies source facts; the converter never asserts them. */
function preparedManifest(): SourceManifest {
  const bytes = readFileSync(join(ROOT, INDEX.source.path));
  const anchors = [...readFileSync(join(ROOT, INDEX.source.path), 'utf8').matchAll(/\[([A-Z0-9-]+)\]/g)].map(
    (match) => match[1] as string,
  );
  return {
    entries: [
      {
        id: INDEX.source.id,
        path: INDEX.source.path,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        anchors: [...new Set(anchors)],
      },
    ],
  };
}

function codes(diagnostics: { code: string }[]): string[] {
  return [...new Set(diagnostics.map((diagnostic) => diagnostic.code))].sort();
}

test('relation rules still mirror specs/relations.json', () => {
  const spec = readJson('specs/relations.json') as {
    relations: Record<string, { from: string[]; to: string[] }>;
    acyclicRelations: string[];
  };
  assert.deepEqual(RELATION_RULES, spec.relations);
  assert.deepEqual(spec.acyclicRelations, ['depends_on']);
});

test('the prepared source manifest matches the declared source record', () => {
  const manifest = preparedManifest();
  assert.equal(manifest.entries[0]?.sha256, EXAMPLE.sources[0]?.sha256);
  assert.deepEqual(manifest.entries[0]?.anchors, INDEX.source.anchors);
});

test('supplied approved example passes shape and semantic validation', () => {
  const result = validateProposal(EXAMPLE, null, preparedManifest());
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.valid, true);
  assert.equal(result.approvable, true);
  assert.equal(result.sourceVerification, 'verified');
});

test('global-constraint fixture passes validation', () => {
  const result = validateProposal(GLOBAL_GRAPH, null, preparedManifest());
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.approvable, true);
});

test('validation without a prepared manifest is a preview, never approvable', () => {
  const result = validateProposal(EXAMPLE);
  assert.equal(result.sourceVerification, 'skipped');
  assert.equal(result.valid, true, 'structure and graph semantics still hold');
  assert.equal(result.approvable, false, 'unverified provenance cannot be approvable');
  assert.deepEqual(codes(result.diagnostics), ['SOURCE_MANIFEST_REQUIRED']);
});

test('a tampered hash and an invented anchor are not approvable without a manifest', () => {
  const candidate = structuredClone(EXAMPLE);
  candidate.sources[0]!.sha256 = '0'.repeat(64);
  candidate.nodes[0]!.sourceRefs = ['src-account#REQ-INVENTED'];
  const result = validateProposal(candidate);
  assert.equal(result.approvable, false);
  assert.deepEqual(codes(result.diagnostics), ['SOURCE_MANIFEST_REQUIRED']);
  assert.equal(result.sourceVerification, 'skipped', 'no source verdict is claimed from the document itself');
});

test('a source absent from the prepared manifest is reported', () => {
  const manifest = preparedManifest();
  const result = validateProposal(EXAMPLE, null, { entries: [] });
  assert.ok(codes(result.diagnostics).includes('SOURCE_NOT_PREPARED'));
  assert.equal(result.approvable, false);
  assert.equal(validateProposal(EXAMPLE, null, manifest).approvable, true, 'positive control still approvable');
});

for (const testCase of INDEX.invalid) {
  test(`malformed fixture ${testCase.file} reports ${testCase.expectedCodes.join(', ')}`, () => {
    const graph = readJson(testCase.file);
    const result = validateProposal(graph, null, preparedManifest());
    assert.equal(result.valid, false, 'a malformed graph must not validate');
    assert.equal(result.approvable, false);
    assert.deepEqual(codes(result.diagnostics), [...testCase.expectedCodes].sort());
    for (const diagnostic of result.diagnostics) {
      assert.ok(diagnostic.message.length > 0, 'diagnostics must be concrete');
      assert.ok(diagnostic.path.length > 0 || diagnostic.ids.length > 0, 'diagnostics must locate the defect');
    }
  });
}

test('semantic defects are invisible to shape validation alone', () => {
  for (const testCase of INDEX.invalid) {
    const graph = readJson(testCase.file);
    const shape = parseProposal(graph);
    if (testCase.expectedCodes.some((code) => code.startsWith('SHAPE_'))) {
      assert.equal(shape.graph, null, `${testCase.file} must fail the shape boundary`);
      continue;
    }
    assert.notEqual(shape.graph, null, `${testCase.file} is structurally well formed`);
    assert.deepEqual(shape.diagnostics, [], `${testCase.file} passes shape validation but not semantics`);
  }
});

test('a duplicate edge triple and a self edge are rejected', () => {
  const graph = structuredClone(EXAMPLE);
  graph.edges.push(structuredClone(graph.edges[0] as (typeof graph.edges)[number]));
  graph.edges.push({
    from: 'task.ui',
    type: 'depends_on',
    to: 'task.ui',
    rationale: 'Synthetic negative case.',
    sourceRefs: ['src-account#ARCH-ACCOUNT'],
  });
  // A self depends_on edge is both an invalid endpoint pair and a trivial ordering cycle.
  // The preview run also reports its own missing prepared source manifest.
  assert.deepEqual(codes(validateProposal(graph).diagnostics), [
    'DUPLICATE_EDGE',
    'SELF_EDGE',
    'SOURCE_MANIFEST_REQUIRED',
    'TASK_CYCLE',
  ]);
  assert.deepEqual(codes(validateProposal(graph, null, preparedManifest()).diagnostics), [
    'DUPLICATE_EDGE',
    'SELF_EDGE',
    'TASK_CYCLE',
  ]);
});

test('source hashes and anchors are checked against the prepared manifest, not the document', () => {
  const manifest = preparedManifest();
  const tampered = structuredClone(EXAMPLE);
  tampered.sources[0]!.sha256 = '0'.repeat(64);
  assert.ok(codes(validateProposal(tampered, null, manifest).diagnostics).includes('SOURCE_HASH_MISMATCH'));

  const invented = structuredClone(EXAMPLE);
  invented.nodes[0]!.sourceRefs = ['src-account#REQ-INVENTED'];
  assert.ok(codes(validateProposal(invented, null, manifest).diagnostics).includes('SOURCE_ANCHOR'));
});

test('update validation against a previous revision reports itself as unimplemented', () => {
  const result = validateProposal(EXAMPLE, EXAMPLE, preparedManifest());
  assert.deepEqual(codes(result.diagnostics), ['UNIMPLEMENTED_UPDATE_VALIDATION']);
  assert.equal(result.approvable, false);
});

test('frontend task receives the shared contract, rules and acceptance without the backend plan', () => {
  const bundle = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  assert.equal(bundle.blocked, false);
  assert.deepEqual(bundle.mandatoryIds, [
    'ac.email',
    'check.email',
    'cmp.ui',
    'con.lead',
    'ctr.email',
    'req.email',
    'task.ui',
  ]);
  assert.ok(!bundle.mandatoryIds.includes('task.api'), 'the backend task record is not frontend context');
  assert.ok(!bundle.mandatoryIds.includes('cmp.api'), 'the backend component record is not frontend context');

  const boundary = bundle.contractBoundaries.find((item) => item.contractId === 'ctr.email');
  assert.deepEqual(boundary?.providerComponentIds, ['cmp.api']);
  assert.deepEqual(boundary?.providerTaskIds, ['task.api']);
  assert.deepEqual(boundary?.consumerComponentIds, ['cmp.ui']);

  assert.match(bundle.renderedContext, /PATCH \/account\/email/);
  assert.match(bundle.renderedContext, /provided by: cmp\.api \(tasks task\.api\)/);
  assert.match(bundle.renderedContext, /invalid input shows an editable field error/);
  assert.match(bundle.renderedContext, /profile: account-integration/);
  assert.ok(!bundle.renderedContext.includes('Validate input and persist account email.'));
});

test('backend task receives the same contract identity', () => {
  const bundle = buildContext(EXAMPLE, { taskIds: ['task.api'] });
  assert.ok(bundle.mandatoryIds.includes('ctr.email'));
  assert.ok(bundle.mandatoryIds.includes('con.lead'));
  assert.ok(!bundle.mandatoryIds.includes('task.ui'));
  assert.equal(
    bundle.contractBoundaries.find((item) => item.contractId === 'ctr.email')?.consumerTaskIds.join(','),
    'task.ui',
  );
});

test('output is independent of source node and edge order', () => {
  const shuffled = structuredClone(EXAMPLE);
  shuffled.nodes.reverse();
  shuffled.edges.reverse();
  const forward = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  const reversed = buildContext(shuffled, { taskIds: ['task.ui'] });
  assert.deepEqual(reversed, forward);
  assert.equal(reversed.bundleHash, forward.bundleHash);

  const reorderedIntent = buildContext(EXAMPLE, { taskIds: ['task.api', 'task.ui'] });
  const canonicalIntent = buildContext(EXAMPLE, { taskIds: ['task.ui', 'task.api'] });
  assert.equal(reorderedIntent.bundleHash, canonicalIntent.bundleHash);
});

test('global constraints and approved task order reach both tasks', () => {
  const frontend = buildContext(GLOBAL_GRAPH, { taskIds: ['task.ui'] });
  const backend = buildContext(GLOBAL_GRAPH, { taskIds: ['task.api'] });
  assert.ok(frontend.mandatoryIds.includes('con.audit'));
  assert.ok(backend.mandatoryIds.includes('con.audit'));
  assert.match(frontend.renderedContext, /con\.audit .* \[global\]/);

  assert.deepEqual(frontend.prerequisiteTaskIds, ['task.api']);
  assert.deepEqual(backend.prerequisiteTaskIds, []);
  assert.ok(!frontend.mandatoryIds.includes('task.api'), 'a prerequisite is reported, not inlined');

  // A decision governing only the backend component stays out of frontend context.
  assert.ok(backend.mandatoryIds.includes('dec.rest'));
  assert.ok(!frontend.mandatoryIds.includes('dec.rest'));
});

test('mandatory content over budget blocks instead of truncating', () => {
  const full = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  const squeezed = buildContext(EXAMPLE, { taskIds: ['task.ui'] }, { budgetBytes: 200 });
  assert.equal(squeezed.blocked, true);
  assert.deepEqual(
    squeezed.blockedReasons.map((reason) => reason.code),
    ['CONTEXT_TOO_LARGE'],
  );
  assert.equal(squeezed.renderedContext, full.renderedContext, 'no interface or constraint is cut to fit');
  assert.deepEqual(squeezed.mandatoryIds, full.mandatoryIds);
  assert.equal(squeezed.renderedBytes, Buffer.byteLength(full.renderedContext, 'utf8'));
  assert.ok(squeezed.renderedBytes > 200);
});

test('unknown, non-task and contradictory intent IDs block instead of being accepted', () => {
  const unknown = buildContext(EXAMPLE, { taskIds: ['task.nope'] });
  assert.deepEqual(unknown.blockedReasons.map((reason) => reason.code), ['UNKNOWN_TASK_ID']);

  const notATask = buildContext(EXAMPLE, { taskIds: ['req.email'] });
  assert.deepEqual(notATask.blockedReasons.map((reason) => reason.code), ['NOT_A_TASK']);

  const empty = buildContext(EXAMPLE, { taskIds: [] });
  assert.deepEqual(empty.blockedReasons.map((reason) => reason.code), ['INVALID_INPUT']);

  const contradictory = buildContext(EXAMPLE, { taskIds: ['task.ui'], requirementIds: ['req.email'], contractIds: ['ctr.other'] });
  assert.deepEqual(contradictory.blockedReasons.map((reason) => reason.code), ['UNKNOWN_INTENT_ID']);

  const outside = structuredClone(EXAMPLE);
  outside.nodes.push({
    id: 'ctr.unrelated',
    kind: 'contract',
    title: 'Unrelated contract',
    description: 'Not connected to the account tasks.',
    sourceRefs: ['src-account#ARCH-ACCOUNT'],
    paths: [],
    tags: [],
    priority: 'should',
    verification: 'not_applicable',
    details: { contractText: 'GET /unrelated', checkProfileId: '', acceptanceText: '' },
  });
  const claimed = buildContext(outside, { taskIds: ['task.ui'], contractIds: ['ctr.unrelated'] });
  assert.deepEqual(claimed.blockedReasons.map((reason) => reason.code), ['INTENT_ID_OUTSIDE_CLOSURE']);
});

test('a consumed contract with no provider blocks the bundle as well as validation', () => {
  const graph = structuredClone(EXAMPLE);
  graph.edges = graph.edges.filter((edge) => edge.type !== 'provides');
  const bundle = buildContext(graph, { taskIds: ['task.ui'] });
  assert.deepEqual(bundle.blockedReasons.map((reason) => reason.code), ['MISSING_CONTRACT_PROVIDER']);
  assert.deepEqual(bundle.blockedReasons[0]?.ids, ['ctr.email']);
});

test('planned paths must stay repository relative', () => {
  const bundle = buildContext(EXAMPLE, { taskIds: ['task.ui'], plannedPaths: ['../outside/file.ts'] });
  assert.deepEqual(bundle.blockedReasons.map((reason) => reason.code), ['INVALID_INPUT']);
});

test('canonical hashing sorts keys, keeps array order and rejects non-integers', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, 1] }), '{"a":[2,1],"b":1}');
  assert.throws(() => canonicalJson({ ratio: 0.5 }), TypeError);
});

// --- FIX-01 regressions -----------------------------------------------------

test('a mismatched hash and an invented anchor are caught when a manifest exists', () => {
  const manifest = preparedManifest();
  const tampered = structuredClone(EXAMPLE);
  tampered.sources[0]!.sha256 = '0'.repeat(64);
  const hashResult = validateProposal(tampered, null, manifest);
  assert.deepEqual(codes(hashResult.diagnostics), ['SOURCE_HASH_MISMATCH']);
  assert.equal(hashResult.approvable, false);

  const invented = structuredClone(EXAMPLE);
  invented.nodes[0]!.sourceRefs = ['src-account#REQ-INVENTED'];
  const anchorResult = validateProposal(invented, null, manifest);
  assert.deepEqual(codes(anchorResult.diagnostics), ['SOURCE_ANCHOR']);
  assert.equal(anchorResult.approvable, false);
});

test('intent ID fields are validated by kind, not by membership in the closure', () => {
  const requirementFieldHoldsComponent = buildContext(EXAMPLE, {
    taskIds: ['task.ui'],
    requirementIds: ['cmp.ui'],
  });
  assert.equal(requirementFieldHoldsComponent.blocked, true);
  assert.deepEqual(requirementFieldHoldsComponent.blockedReasons.map((reason) => reason.code), ['INTENT_ID_WRONG_KIND']);
  assert.deepEqual(requirementFieldHoldsComponent.blockedReasons[0]?.ids, ['cmp.ui']);
  assert.match(requirementFieldHoldsComponent.blockedReasons[0]?.message ?? '', /requirementIds must name requirement records, but cmp\.ui is a component/);

  const contractFieldHoldsRequirement = buildContext(EXAMPLE, {
    taskIds: ['task.ui'],
    contractIds: ['req.email'],
  });
  assert.deepEqual(contractFieldHoldsRequirement.blockedReasons.map((reason) => reason.code), ['INTENT_ID_WRONG_KIND']);
  assert.match(
    contractFieldHoldsRequirement.blockedReasons[0]?.message ?? '',
    /contractIds must name contract records, but req\.email is a requirement/,
  );

  const bothWrong = buildContext(EXAMPLE, {
    taskIds: ['task.ui'],
    requirementIds: ['cmp.ui'],
    contractIds: ['req.email'],
  });
  assert.deepEqual(bothWrong.blockedReasons.map((reason) => reason.code), ['INTENT_ID_WRONG_KIND']);
  assert.deepEqual(bothWrong.blockedReasons[0]?.ids, ['cmp.ui', 'req.email']);
});

test('correctly typed intent IDs are accepted, and omitted lists stay optional', () => {
  const declared = buildContext(EXAMPLE, {
    taskIds: ['task.ui'],
    requirementIds: ['req.email'],
    contractIds: ['ctr.email'],
  });
  assert.equal(declared.blocked, false);
  assert.deepEqual(declared.blockedReasons, []);

  const omitted = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  assert.equal(omitted.blocked, false);
  assert.equal(declared.bundleHash, omitted.bundleHash, 'declaring the mandatory IDs does not change the bundle');
});

test('unknown and correctly typed but out-of-closure intent IDs still block', () => {
  const unknown = buildContext(EXAMPLE, { taskIds: ['task.ui'], contractIds: ['ctr.nope'] });
  assert.deepEqual(unknown.blockedReasons.map((reason) => reason.code), ['UNKNOWN_INTENT_ID']);

  const wider = structuredClone(EXAMPLE);
  wider.nodes.push({
    id: 'req.billing',
    kind: 'requirement',
    title: 'Unrelated billing requirement',
    description: 'Not connected to the account tasks.',
    sourceRefs: ['src-account#ARCH-ACCOUNT'],
    paths: [],
    tags: [],
    priority: 'should',
    verification: 'not_applicable',
    details: { contractText: '', checkProfileId: '', acceptanceText: '' },
  });
  const outside = buildContext(wider, { taskIds: ['task.ui'], requirementIds: ['req.billing'] });
  assert.deepEqual(outside.blockedReasons.map((reason) => reason.code), ['INTENT_ID_OUTSIDE_CLOSURE']);
  assert.deepEqual(outside.blockedReasons[0]?.ids, ['req.billing']);
});

test('planned paths follow the approved repository-relative path policy', () => {
  const unsafe = [
    'src\\..\\outside.ts',
    '/etc/passwd',
    '../outside/file.ts',
    'C:/Users/someone/file.ts',
    `src/${String.fromCharCode(0)}nul.ts`,
    '',
  ];
  for (const path of unsafe) {
    const bundle = buildContext(EXAMPLE, { taskIds: ['task.ui'], plannedPaths: [path] });
    assert.deepEqual(
      bundle.blockedReasons.map((reason) => reason.code),
      ['INVALID_INPUT'],
      `expected ${JSON.stringify(path)} to be rejected`,
    );
    assert.match(bundle.blockedReasons[0]?.message ?? '', /repository-relative/);
  }

  const legal = buildContext(EXAMPLE, { taskIds: ['task.ui'], plannedPaths: ['src/ui/email.ts'] });
  assert.equal(legal.blocked, false, 'a legal relative path is a control, not a defect');
});

test('a mandatory check description reaches the rendering and changes the hash', () => {
  const mutated = structuredClone(EXAMPLE);
  const check = mutated.nodes.find((node) => node.id === 'check.email');
  assert.ok(check);
  check.description = 'UNIQUE-VERIFICATION-REQUIREMENT-XYZ: assert the 422 body carries code INVALID_EMAIL and field email.';

  const before = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  const after = buildContext(mutated, { taskIds: ['task.ui'] });
  assert.ok(after.mandatoryIds.includes('check.email'));
  assert.match(after.renderedContext, /UNIQUE-VERIFICATION-REQUIREMENT-XYZ/);
  assert.ok(!before.renderedContext.includes('UNIQUE-VERIFICATION-REQUIREMENT-XYZ'));
  assert.notEqual(after.bundleHash, before.bundleHash, 'rendered-text changes must move the hash');

  assert.match(after.renderedContext, /check\.email \[must\/automated\] Email integration check/);
  assert.match(after.renderedContext, /profile: account-integration/);
  assert.match(after.renderedContext, /covers acceptance: ac\.email/);
  assert.match(after.renderedContext, /never authorizes a command and never reports a pass/);
});

test('a check shared by two acceptance criteria is mapped once without duplicated prose', () => {
  const shared = structuredClone(EXAMPLE);
  shared.nodes.push({
    id: 'ac.email.error',
    kind: 'acceptance',
    title: 'Invalid email flow',
    description: 'Second criterion covered by the same profile.',
    sourceRefs: ['src-account#AC-EMAIL'],
    paths: [],
    tags: ['account'],
    priority: 'must',
    verification: 'automated',
    details: { contractText: '', checkProfileId: '', acceptanceText: 'An invalid email returns 422 and stays editable.' },
  });
  shared.edges.push(
    {
      from: 'req.email',
      type: 'accepted_by',
      to: 'ac.email.error',
      rationale: 'Second approved criterion for the same requirement.',
      sourceRefs: ['src-account#AC-EMAIL'],
    },
    {
      from: 'ac.email.error',
      type: 'verified_by',
      to: 'check.email',
      rationale: 'The same approved profile covers both criteria.',
      sourceRefs: ['src-account#AC-EMAIL'],
    },
  );

  const bundle = buildContext(shared, { taskIds: ['task.ui'] });
  assert.ok(bundle.mandatoryIds.includes('ac.email.error'));
  const occurrences = bundle.renderedContext.split('Execute trusted fixture profile.').length - 1;
  assert.equal(occurrences, 1, 'the check description appears once');
  assert.match(bundle.renderedContext, /covers acceptance: ac\.email, ac\.email\.error/);
});

test('a larger mandatory description is accounted for at the byte-budget boundary', () => {
  const mutated = structuredClone(EXAMPLE);
  const check = mutated.nodes.find((node) => node.id === 'check.email');
  assert.ok(check);
  check.description = `${'verification detail '.repeat(40)}end.`;

  const exact = buildContext(mutated, { taskIds: ['task.ui'] });
  const atBudget = buildContext(mutated, { taskIds: ['task.ui'] }, { budgetBytes: exact.renderedBytes });
  const underBudget = buildContext(mutated, { taskIds: ['task.ui'] }, { budgetBytes: exact.renderedBytes - 1 });

  assert.equal(exact.renderedBytes, Buffer.byteLength(exact.renderedContext, 'utf8'));
  assert.ok(exact.renderedContext.includes(check.description), 'the full description is inside the accounted bytes');
  assert.equal(atBudget.blocked, false, 'exactly at the budget is not over it');
  assert.equal(underBudget.blocked, true);
  assert.deepEqual(underBudget.blockedReasons.map((reason) => reason.code), ['CONTEXT_TOO_LARGE']);
  assert.equal(underBudget.renderedContext, exact.renderedContext, 'still no truncation');
});

// --- Milestone 2: bounded optional context ----------------------------------

const OPTIONAL_GRAPH = readJson('fixtures/graphs/valid-optional-context.json') as RequirementsGraph;
const OPTIONAL_INTENT = { taskIds: ['task.ui'] };
const MANDATORY_ONLY_SET = [
  'ac.email',
  'check.email',
  'cmp.ui',
  'con.lead',
  'ctr.email',
  'req.email',
  'task.ui',
];

/** Rendering when the budget forces a blocked mandatory-only result. */
function mandatoryOnlyText(graph: RequirementsGraph): string {
  const blocked = buildContext(graph, OPTIONAL_INTENT, { budgetBytes: 1 });
  assert.equal(blocked.blocked, true);
  return blocked.renderedContext;
}

test('every valid fixture still validates with prepared source facts', () => {
  const manifest = preparedManifest();
  for (const entry of INDEX.valid) {
    const result = validateProposal(readJson(entry.file), null, manifest);
    assert.deepEqual(result.diagnostics, [], `${entry.file} must validate`);
    assert.equal(result.approvable, true);
  }
});

test('optional context never changes the mandatory set or imports counterparts', () => {
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  assert.deepEqual(bundle.mandatoryIds, MANDATORY_ONLY_SET);
  assert.equal(bundle.blocked, false);

  for (const id of ['cmp.api', 'task.api']) {
    assert.ok(!bundle.includedIds.includes(id), `${id} must never be optional context`);
    assert.ok(!bundle.deferredIds.includes(id), `${id} must not even be deferred`);
  }
  for (const id of bundle.includedIds) {
    const kind = OPTIONAL_GRAPH.nodes.find((node) => node.id === id)?.kind;
    if (!bundle.mandatoryIds.includes(id)) {
      assert.ok(
        ['requirement', 'constraint', 'decision', 'acceptance', 'check'].includes(kind ?? ''),
        `${id} has kind ${kind}, which is not an optional candidate kind`,
      );
    }
  }
});

test('unrelated and out-of-distance records are excluded, not deferred', () => {
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  const reported = [...bundle.includedIds, ...bundle.deferredIds];
  for (const id of ['req.billing', 'ac.billing', 'con.billing']) {
    assert.ok(!reported.includes(id), `${id} is a disconnected record and must not be reported at all`);
  }
  assert.ok(!reported.includes('req.audit.export'), 'a record three hops away is outside the candidate scope');
  assert.ok(!bundle.renderedContext.includes('Change billing plan'));
  assert.ok(!bundle.renderedContext.includes('Export the audit log'));
});

test('optional ranking follows tag, path, distance and stable ID tie-break', () => {
  const ranked = rankOptionalCandidates(OPTIONAL_GRAPH, MANDATORY_ONLY_SET);
  assert.deepEqual(
    ranked.map((candidate) => [candidate.id, candidate.score, candidate.distance]),
    [
      ['req.email.audit', 8, 1],
      ['ac.audit', 2, 2],
      ['dec.a11y', 2, 2],
      ['dec.forms', 2, 2],
    ],
  );
  const top = ranked[0];
  assert.deepEqual(top?.sharedTags, ['account']);
  assert.equal(top?.pathRelated, true);
  // The last three tie on score and distance, so only the ID breaks the tie.
  assert.deepEqual(ranked.slice(1).map((candidate) => candidate.id), ['ac.audit', 'dec.a11y', 'dec.forms']);

  // Rendering order changed with ctx-render-0.4.0: dec.a11y and dec.forms
  // govern req.email.audit, so they now render inside its unit as required
  // rules instead of as later standalone entries. The candidates that head a
  // unit still appear in ranking order.
  const rendered = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT).renderedContext;
  const unitHeads = ['req.email.audit', 'ac.audit'].map((id) => rendered.indexOf(`\n${id} [`));
  assert.ok(unitHeads.every((position) => position > 0));
  assert.deepEqual([...unitHeads].sort((a, b) => a - b), unitHeads, 'unit heads render in ranking order');
  assert.ok(
    rendered.indexOf('required rule dec.a11y') > unitHeads[0]! &&
      rendered.indexOf('required rule dec.a11y') < unitHeads[1]!,
    'a governing rule renders inside the unit of the record it governs',
  );
});

test('path relatedness supports equality, containment and a trailing wildcard only', () => {
  assert.equal(pathsRelated('apps/frontend/**', 'apps/frontend/**'), true);
  assert.equal(pathsRelated('apps/frontend/**', 'apps/frontend/email/Form.ts'), true);
  assert.equal(pathsRelated('apps/frontend', 'apps/frontend/email/Form.ts'), true);
  assert.equal(pathsRelated('apps/frontend/**', 'apps/backend/**'), false);
  assert.equal(pathsRelated('apps/*/email', 'apps/frontend/email'), false, 'inner globs are not interpreted');
  assert.equal(pathsRelated('apps/front?nd/**', 'apps/frontend/Form.ts'), false);
  assert.equal(pathsRelated('apps/[a-z]/x', 'apps/a/x'), false);
  assert.equal(pathsRelated('', 'apps/frontend/**'), false);
});

test('each rendered optional unit is complete', () => {
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  const optionalIds = bundle.includedIds.filter((id) => !bundle.mandatoryIds.includes(id));
  assert.deepEqual(optionalIds, ['ac.audit', 'dec.a11y', 'dec.forms', 'req.email.audit']);
  for (const id of optionalIds) {
    const node = OPTIONAL_GRAPH.nodes.find((candidate) => candidate.id === id);
    assert.ok(node);
    assert.ok(bundle.renderedContext.includes(`${id} [${node.priority}/${node.verification}] ${node.title}`));
    assert.ok(bundle.renderedContext.includes(node.description), `${id} description must be complete`);
  }
  // Unit heads carry the relevance line; governing rules carry a required-rule
  // line with their full text (ctx-render-0.4.0).
  for (const id of ['req.email.audit', 'ac.audit']) {
    const kind = OPTIONAL_GRAPH.nodes.find((node) => node.id === id)?.kind;
    assert.match(bundle.renderedContext, new RegExp(`relevance: kind=${kind} distance=[12] score=\\d+`));
  }
  assert.match(bundle.renderedContext, /required rule dec\.a11y \[should\/not_applicable\] Accessible form errors/);
  assert.match(bundle.renderedContext, /governed by: dec\.a11y, dec\.forms/);
  assert.match(bundle.renderedContext, /acceptance: After a successful change, the audit list shows actor and timestamp\./);
  assert.match(bundle.renderedContext, /manual criterion: no automated check can report this as verified\./);
  assert.match(bundle.renderedContext, /not task seeds, not prerequisites and not authorization to edit anything/);
});

test('optional selection is independent of node, edge and intent order', () => {
  const shuffled = structuredClone(OPTIONAL_GRAPH);
  shuffled.nodes.reverse();
  shuffled.edges.reverse();
  const forward = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  const reversed = buildContext(shuffled, OPTIONAL_INTENT);
  assert.deepEqual(reversed, forward);
  assert.equal(reversed.bundleHash, forward.bundleHash);

  const tight = Math.floor((forward.renderedBytes + Buffer.byteLength(mandatoryOnlyText(OPTIONAL_GRAPH), 'utf8')) / 2);
  const forwardTight = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT, { budgetBytes: tight });
  const reversedTight = buildContext(shuffled, OPTIONAL_INTENT, { budgetBytes: tight });
  assert.deepEqual(reversedTight, forwardTight, 'a partially deferred bundle is order independent too');
});

test('an exact byte budget includes every optional record, one byte less defers the last', () => {
  const full = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  assert.deepEqual(full.deferredIds, []);
  assert.equal(full.renderedBytes, Buffer.byteLength(full.renderedContext, 'utf8'));
  assert.ok(full.renderedBytes > full.renderedContext.length, 'the fixture carries multibyte text');

  const exact = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT, { budgetBytes: full.renderedBytes });
  assert.equal(exact.blocked, false);
  assert.deepEqual(exact.includedIds, full.includedIds);
  assert.deepEqual(exact.deferredIds, []);

  // dec.a11y and dec.forms are governing rules inside the first unit, so the
  // last unit tried is ac.audit and that is what one byte less defers.
  const oneLess = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT, { budgetBytes: full.renderedBytes - 1 });
  assert.equal(oneLess.blocked, false, 'an optional omission never blocks');
  assert.deepEqual(oneLess.deferredIds, ['ac.audit'], 'the last unit that did not fit is the one deferred');
  assert.ok(oneLess.renderedBytes <= full.renderedBytes - 1);
  assert.match(oneLess.renderedContext, /# DEFERRED RELEVANT RECORDS \(NOT INCLUDED\)/);
  assert.match(oneLess.renderedContext, /ac\.audit \[acceptance\] Audit entry visible/);
  assert.ok(
    !oneLess.renderedContext.includes('the audit list shows actor and timestamp'),
    'a deferred record contributes a hint, not its prose',
  );
  assert.match(oneLess.renderedContext, /no retrieval operation exists yet/);
  assert.match(oneLess.renderedContext, /データ入力/, 'an included unit keeps its multibyte governing rule');
});

test('when only mandatory text fits, hints are dropped but deferred IDs are still reported', () => {
  const mandatoryBytes = Buffer.byteLength(mandatoryOnlyText(OPTIONAL_GRAPH), 'utf8');
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT, { budgetBytes: mandatoryBytes });
  assert.equal(bundle.blocked, false);
  assert.deepEqual(bundle.includedIds, bundle.mandatoryIds);
  assert.deepEqual(bundle.deferredIds, ['ac.audit', 'dec.a11y', 'dec.forms', 'req.email.audit']);
  assert.equal(bundle.renderedBytes, mandatoryBytes, 'no mandatory byte was given up for a hint');
  assert.ok(!bundle.renderedContext.includes('DEFERRED RELEVANT RECORDS'));
  assert.match(bundle.renderedContext, /PATCH \/account\/email/);
});

test('mandatory overflow still blocks with no optional selection at all', () => {
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT, { budgetBytes: 200 });
  assert.equal(bundle.blocked, true);
  assert.deepEqual(bundle.blockedReasons.map((reason) => reason.code), ['CONTEXT_TOO_LARGE']);
  assert.deepEqual(bundle.includedIds, bundle.mandatoryIds);
  assert.deepEqual(bundle.deferredIds, []);
  assert.equal(bundle.renderedContext, mandatoryOnlyText(OPTIONAL_GRAPH), 'mandatory text stays complete');
  assert.match(bundle.renderedContext, /invalid input shows an editable field error/);
});

test('a graph with no optional candidates renders no optional or deferred section', () => {
  const bundle = buildContext(EXAMPLE, { taskIds: ['task.ui'] });
  assert.deepEqual(bundle.includedIds, bundle.mandatoryIds);
  assert.deepEqual(bundle.deferredIds, []);
  assert.ok(!bundle.renderedContext.includes('OPTIONAL CONTEXT'));
  assert.ok(!bundle.renderedContext.includes('DEFERRED RELEVANT RECORDS'));
});

// --- O1: optional records keep their governing rules -------------------------

/** The coordinator's O1 reproduction, built on the committed fixture. */
function graphWithLongGuardRule(): { graph: RequirementsGraph; ruleId: string; ruleText: string } {
  const graph = structuredClone(OPTIONAL_GRAPH);
  const source = graph.nodes.find((node) => node.kind === 'constraint');
  assert.ok(source);
  const rule = structuredClone(source);
  rule.id = 'con.audit.guard';
  rule.tags = [];
  rule.description = `AUDIT_REQUIRED_RULE: redact addresses before recording them. ${'Required detail. '.repeat(500)}`;
  graph.nodes.push(rule);
  const governed = graph.nodes.find((node) => node.id === 'req.email.audit');
  assert.ok(governed);
  graph.edges.push({
    from: 'req.email.audit',
    type: 'governed_by',
    to: rule.id,
    rationale: 'Synthetic approved governance case',
    sourceRefs: governed.sourceRefs,
  });
  return { graph, ruleId: rule.id, ruleText: rule.description };
}

test('O1: an optional record is never rendered without the rule that governs it', () => {
  const { graph, ruleId, ruleText } = graphWithLongGuardRule();
  assert.equal(validateProposal(graph, null, preparedManifest()).approvable, true, 'the fixture stays approvable');

  // Sufficient budget: the requirement and its rule arrive together.
  const roomy = buildContext(graph, OPTIONAL_INTENT);
  assert.ok(roomy.includedIds.includes('req.email.audit'));
  assert.ok(roomy.includedIds.includes(ruleId));
  assert.ok(roomy.renderedContext.includes(ruleText), 'the governing rule text is delivered, not just named');
  assert.match(roomy.renderedContext, /governed by: .*con\.audit\.guard/);

  // Tight budget: the unit does not fit, so the requirement defers instead of
  // rendering without its qualification.
  const tight = buildContext(graph, OPTIONAL_INTENT, { budgetBytes: 4000 });
  assert.equal(tight.blocked, false, 'an optional omission never blocks');
  assert.ok(!tight.includedIds.includes('req.email.audit'), 'the dependent record defers with its rule');
  assert.ok(!tight.includedIds.includes(ruleId));
  assert.ok(!tight.renderedContext.includes('AUDIT_REQUIRED_RULE'));
  assert.ok(tight.deferredIds.includes('req.email.audit'));
  assert.deepEqual(tight.mandatoryIds, MANDATORY_ONLY_SET, 'mandatory selection is untouched');
  assert.equal(
    tight.includedIds.some((id) => tight.deferredIds.includes(id)),
    false,
    'includedIds and deferredIds stay disjoint',
  );
});

test('O1: a governing rule outside the candidate distance limit is still delivered', () => {
  const graph = structuredClone(OPTIONAL_GRAPH);
  graph.nodes.push(
    {
      id: 'req.api.retry',
      kind: 'requirement',
      title: 'Retry a failed email write',
      description: 'The service retries a failed email write once.',
      sourceRefs: ['src-account#ARCH-ACCOUNT'],
      paths: [],
      tags: [],
      priority: 'should',
      verification: 'not_applicable',
      details: { contractText: '', checkProfileId: '', acceptanceText: '' },
    },
    {
      id: 'con.retry.window',
      kind: 'constraint',
      title: 'Retry window',
      description: 'RETRY_WINDOW_RULE: a retry may only happen inside the same request window.',
      sourceRefs: ['src-account#ARCH-ACCOUNT'],
      paths: [],
      tags: [],
      priority: 'must',
      verification: 'not_applicable',
      details: { contractText: '', checkProfileId: '', acceptanceText: '' },
    },
  );
  graph.edges.push(
    {
      from: 'req.api.retry',
      type: 'affects',
      to: 'cmp.api',
      rationale: 'The retry requirement lands in the account service.',
      sourceRefs: ['src-account#ARCH-ACCOUNT'],
    },
    {
      from: 'req.api.retry',
      type: 'governed_by',
      to: 'con.retry.window',
      rationale: 'Approved constraint on retry behavior.',
      sourceRefs: ['src-account#ARCH-ACCOUNT'],
    },
  );
  assert.deepEqual(validateProposal(graph, null, preparedManifest()).diagnostics, []);

  const ranked = rankOptionalCandidates(graph, MANDATORY_ONLY_SET);
  const retry = ranked.find((candidate) => candidate.id === 'req.api.retry');
  assert.equal(retry?.distance, 2, 'the requirement is a distance-2 candidate through cmp.api');
  assert.ok(
    !ranked.some((candidate) => candidate.id === 'con.retry.window'),
    'its rule is three hops away and is not itself a candidate',
  );
  assert.deepEqual(retry?.governingIds, ['con.retry.window']);

  const bundle = buildContext(graph, OPTIONAL_INTENT);
  assert.ok(bundle.includedIds.includes('req.api.retry'));
  assert.ok(bundle.includedIds.includes('con.retry.window'), 'the out-of-range rule is not silently lost');
  assert.match(bundle.renderedContext, /RETRY_WINDOW_RULE/);
  // Traversing through cmp.api for distance must not import the component.
  assert.ok(!bundle.includedIds.includes('cmp.api'));
  assert.ok(!bundle.includedIds.includes('task.api'));
});

test('O1: a rule shared by two optional records renders once', () => {
  const graph = structuredClone(OPTIONAL_GRAPH);
  graph.nodes.push({
    id: 'req.email.notify',
    kind: 'requirement',
    title: 'Notify on email change',
    description: 'The user receives a notification after an email change.',
    sourceRefs: ['src-account#REQ-EMAIL'],
    paths: [],
    tags: [],
    priority: 'should',
    verification: 'not_applicable',
    details: { contractText: '', checkProfileId: '', acceptanceText: '' },
  });
  graph.edges.push(
    {
      from: 'req.email.notify',
      type: 'accepted_by',
      to: 'ac.email',
      rationale: 'The approved criterion also covers the notification path.',
      sourceRefs: ['src-account#AC-EMAIL'],
    },
    {
      from: 'req.email.notify',
      type: 'governed_by',
      to: 'dec.forms',
      rationale: 'The same approved shared-form decision applies.',
      sourceRefs: ['src-account#ARCH-ACCOUNT'],
    },
  );
  assert.deepEqual(validateProposal(graph, null, preparedManifest()).diagnostics, []);

  const bundle = buildContext(graph, OPTIONAL_INTENT);
  assert.ok(bundle.includedIds.includes('req.email.audit'));
  assert.ok(bundle.includedIds.includes('req.email.notify'));
  const ruleText = graph.nodes.find((node) => node.id === 'dec.forms')?.description as string;
  assert.equal(
    bundle.renderedContext.split(ruleText).length - 1,
    1,
    'the shared rule text renders exactly once',
  );
  // Both dependents still name it, so the mapping is not lost by rendering once.
  assert.equal(bundle.renderedContext.split('governed by: dec.forms').length - 1, 1);
  assert.match(bundle.renderedContext, /governed by: dec\.a11y, dec\.forms/);
});

test('O1: a governing rule already in mandatory context is not duplicated', () => {
  const graph = structuredClone(OPTIONAL_GRAPH);
  graph.edges.push({
    from: 'req.email.audit',
    type: 'governed_by',
    to: 'con.lead',
    rationale: 'Contract approval also governs the audited change.',
    sourceRefs: ['src-account#ARCH-ACCOUNT'],
  });
  assert.deepEqual(validateProposal(graph, null, preparedManifest()).diagnostics, []);

  const bundle = buildContext(graph, OPTIONAL_INTENT);
  assert.ok(bundle.mandatoryIds.includes('con.lead'));
  assert.equal(
    bundle.renderedContext.split('Only the designated lead approves shared contract changes.').length - 1,
    1,
    'the mandatory rule text is not repeated in the optional section',
  );
  assert.match(bundle.renderedContext, /governed by: con\.lead, dec\.a11y, dec\.forms/);
  assert.equal(bundle.includedIds.filter((id) => id === 'con.lead').length, 1);
});

test('O1: optional records without governance are unaffected', () => {
  const bundle = buildContext(OPTIONAL_GRAPH, OPTIONAL_INTENT);
  assert.ok(bundle.includedIds.includes('ac.audit'));
  const acAudit = rankOptionalCandidates(OPTIONAL_GRAPH, MANDATORY_ONLY_SET).find(
    (candidate) => candidate.id === 'ac.audit',
  );
  assert.deepEqual(acAudit?.governingIds, []);
  const unitStart = bundle.renderedContext.indexOf('\nac.audit [');
  const unitText = bundle.renderedContext.slice(unitStart, bundle.renderedContext.indexOf('\nOptional records are'));
  assert.ok(!unitText.includes('required rule'), 'no governance section is invented for a record with no rules');
  assert.ok(!unitText.includes('governed by:'));
});
