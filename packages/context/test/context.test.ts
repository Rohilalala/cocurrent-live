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

test('validation without a prepared manifest reports source verification as skipped', () => {
  const result = validateProposal(EXAMPLE);
  assert.equal(result.sourceVerification, 'skipped');
  assert.equal(result.valid, true);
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
  assert.deepEqual(codes(validateProposal(graph).diagnostics), ['DUPLICATE_EDGE', 'SELF_EDGE', 'TASK_CYCLE']);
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
  assert.match(bundle.renderedContext, /profile=account-integration/);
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
