import { test } from 'vitest';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.js';
import { AnalysisInputError, parseApprovedGraph, parseCandidateInputs } from '../src/input.js';
import { mappedConsumerIds, mappedProviderIds, indexGraph } from '../src/graph.js';
import type { Finding } from '../src/types.js';
import { approvedGraph, inputs, readRequirementsDocument, reversed, scope, snapshot, REVISION } from './helpers.js';

function ids(findings: Finding[]): string[] {
  return findings.map((finding) => finding.id.split('.').slice(0, 2).join('.'));
}

function only(findings: Finding[], prefix: string): Finding {
  const matched = findings.filter((finding) => finding.id.startsWith(prefix + '.'));
  assert.equal(matched.length, 1, 'expected exactly one ' + prefix + ' finding, saw ' + JSON.stringify(ids(findings)));
  return matched[0];
}

test('disjoint declared scopes and in-scope saves produce no finding at all', () => {
  const graph = approvedGraph();
  const result = classify(
    inputs(
      [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/backend/**'])],
      [snapshot('s1', ['apps/frontend/account/form.ts']), snapshot('s2', ['apps/backend/account/update-email.ts'])],
    ),
    graph,
  );
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.unmappedPaths, []);
  assert.equal(result.specRevision, REVISION);
  assert.ok(result.notProven.length > 0);
});

test('overlapping declared scopes raise a coordination risk, never a proven conflict', () => {
  const result = classify(
    inputs(
      [scope('s1', ['task.ui'], ['apps/frontend/**']), scope('s2', ['task.api'], ['apps/frontend/account/form.ts'])],
      [],
    ),
    approvedGraph(),
  );
  const finding = only(result.findings, 'scope.overlap');
  assert.equal(finding.category, 'scope');
  assert.equal(finding.severity, 'warning');
  assert.equal(finding.state, 'open');
  assert.equal(finding.candidateId, null);
  assert.equal(finding.revision, REVISION);
  assert.deepEqual(finding.paths, ['apps/frontend/**', 'apps/frontend/account/form.ts']);
  assert.deepEqual(finding.affectedIds, ['task.api', 'task.ui']);
  assert.match(finding.summary, /not a proven Git conflict/);
  assert.deepEqual(finding.evidenceRefs, []);
});

test('touching an approved contract names its mapped consumers and providers', () => {
  const graph = approvedGraph();
  const index = indexGraph(graph);
  assert.deepEqual(mappedConsumerIds(index, 'ctr.email'), ['cmp.ui', 'task.ui']);
  assert.deepEqual(mappedProviderIds(index, 'ctr.email'), ['cmp.api', 'task.api']);
  const result = classify(
    inputs(
      [scope('s2', ['task.api'], ['apps/backend/**', 'contracts/account.json'])],
      [snapshot('s2', ['apps/backend/account/update-email.ts', 'contracts/account.json'])],
    ),
    graph,
  );
  const finding = only(result.findings, 'contract.touched');
  assert.equal(finding.category, 'contract');
  assert.equal(finding.severity, 'warning');
  assert.deepEqual(finding.paths, ['contracts/account.json']);
  assert.deepEqual(finding.affectedIds, ['cmp.api', 'cmp.ui', 'ctr.email', 'task.api', 'task.ui']);
  assert.match(finding.summary, /Mapped consumers: cmp\.ui, task\.ui/);
  assert.match(finding.summary, /executed contract check is required/);
});

test('unknown paths stay unmapped and are never claimed to be safe', () => {
  const result = classify(
    inputs([scope('s1', ['task.ui'], ['apps/frontend/**', 'docs/notes.md'])], [snapshot('s1', ['docs/notes.md'])]),
    approvedGraph(),
  );
  const finding = only(result.findings, 'scope.unmapped');
  assert.equal(finding.severity, 'info');
  assert.deepEqual(finding.paths, ['docs/notes.md']);
  assert.deepEqual(result.unmappedPaths, ['docs/notes.md']);
  assert.match(finding.summary, /explicit coverage gap/);
});

test('a save outside the declared scope is reported separately from overlap', () => {
  const result = classify(
    inputs([scope('s1', ['task.ui'], ['apps/frontend/**'])], [snapshot('s1', ['apps/backend/account/update-email.ts'])]),
    approvedGraph(),
  );
  const finding = only(result.findings, 'scope.outofscope');
  assert.equal(finding.severity, 'warning');
  assert.deepEqual(finding.paths, ['apps/backend/account/update-email.ts']);
  assert.equal(result.findings.some((item) => item.id.startsWith('scope.overlap.')), false);
});

test('findings are byte identical whatever order the inputs arrive in', () => {
  const graph = approvedGraph();
  const scopes = [
    scope('s1', ['task.ui'], ['apps/frontend/**', 'contracts/account.json']),
    scope('s2', ['task.api'], ['apps/backend/**', 'contracts/account.json']),
  ];
  const snapshots = [
    snapshot('s1', ['apps/frontend/account/form.ts', 'contracts/account.json', 'docs/notes.md']),
    snapshot('s2', ['apps/backend/account/update-email.ts']),
  ];
  const straight = classify(inputs(scopes, snapshots), graph);
  const shuffledGraph = { ...graph, nodes: reversed(graph.nodes), edges: reversed(graph.edges) };
  const shuffled = classify(inputs(reversed(scopes), reversed(snapshots)), shuffledGraph);
  assert.equal(JSON.stringify(shuffled), JSON.stringify(straight));
  assert.ok(straight.findings.length >= 3);
});

test('findings are ordered blocking, warning, info and never depend on discovery order', () => {
  const result = classify(
    inputs(
      [scope('s1', ['task.ui', 'task.missing'], ['apps/frontend/**'])],
      [snapshot('s1', ['apps/frontend/form.ts', 'contracts/account.json', 'docs/notes.md'])],
    ),
    approvedGraph(),
  );
  const severities = result.findings.map((finding) => finding.severity);
  const rank = { blocking: 0, warning: 1, info: 2 };
  const ranks = severities.map((severity) => rank[severity]);
  assert.deepEqual(ranks, [...ranks].toSorted((a, b) => a - b));
  assert.equal(severities[0], 'blocking');
  assert.match(only(result.findings, 'context.unknownid').summary, /task\.missing/);
});

/** The same overlapping declaration, observed at an arbitrary approved revision. */
const buildOverlapAt = (revision: number) =>
  classify(
    inputs(
      [
        scope('s1', ['task.ui'], ['apps/frontend/**'], { expectedSpecRevision: revision }),
        scope('s2', ['task.api'], ['apps/frontend/**'], { expectedSpecRevision: revision }),
      ],
      [],
    ),
    approvedGraph(revision),
  );

test('the same risk keeps one identifier across approved revisions', () => {
  const before = only(buildOverlapAt(REVISION).findings, 'scope.overlap');
  const after = only(buildOverlapAt(REVISION + 1).findings, 'scope.overlap');
  assert.equal(before.id, after.id);
  assert.equal(before.revision, REVISION);
  assert.equal(after.revision, REVISION + 1);
});

test('untrusted input is rejected at the boundary with an exact location', () => {
  assert.throws(
    () =>
      parseCandidateInputs({
        projectId: 'example-account',
        epochId: 'epoch-1',
        activeCheckProfileDigest: null,
        scopes: [],
        snapshots: [
          {
            sessionId: 's1',
            epochId: 'epoch-1',
            sequence: 1,
            specRevision: 3,
            intentRevision: 1,
            manifestHash: 'a'.repeat(64),
            files: [{ path: '../../etc/passwd', operation: 'upsert' }],
          },
        ],
        evidence: [],
      }),
    (error: unknown) => {
      assert.ok(error instanceof AnalysisInputError);
      assert.equal(error.code, 'UNSAFE_PATH');
      assert.equal(error.path, '/snapshots/0/files/0/path');
      return true;
    },
  );
});

test('a dangling approved edge is refused instead of silently ignored', () => {
  const document = readRequirementsDocument() as { edges: { from: string; type: string; to: string }[] };
  document.edges[0].to = 'ctr.missing';
  assert.throws(() => parseApprovedGraph(document, REVISION), (error: unknown) => {
    assert.ok(error instanceof AnalysisInputError);
    assert.equal(error.code, 'DANGLING_EDGE');
    return true;
  });
});

test('inputs from another project are refused rather than cross-classified', () => {
  const other = { ...inputs([], []), projectId: 'other-project' };
  assert.throws(() => classify(other, approvedGraph()), (error: unknown) => {
    assert.ok(error instanceof AnalysisInputError);
    assert.equal(error.code, 'PROJECT_MISMATCH');
    return true;
  });
});
