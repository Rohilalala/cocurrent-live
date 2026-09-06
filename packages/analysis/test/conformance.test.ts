/**
 * Executes the portable conformance corpus in fixtures/conformance.
 *
 * The corpus is plain JSON: it imports nothing from this package and installs nothing, so
 * Aditya's future shared-validator tests and Aditya 2's future runner boundary can read the
 * same files. This test only asserts the `expectedLocal` half of each case, which is the
 * behaviour packages/analysis executes today. The `upstreamGate` half is required future
 * behaviour that this package neither implements nor executes, and for which no owner
 * integration evidence has been accepted here; it is asserted to be marked pending and is
 * never simulated. It makes no claim about another agent's unseen branch.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classify } from '../src/classify.ts';
import { reconcileFindings } from '../src/findings.ts';
import { parseApprovedGraph, parseCandidateInputs } from '../src/input.ts';
import type { AnalysisResult, ApprovedGraph, Finding } from '../src/types.ts';

const CORPUS = new URL('../fixtures/conformance/', import.meta.url);
const REPOSITORY_ROOT = new URL('../../../', import.meta.url);

type FindingExpectation = {
  idPrefix: string;
  category: string;
  severity: string;
  state: string;
  revision: number;
};

type Expectation = {
  verifiedCheckIds?: string[];
  currentVerifiedCheckIds?: string[];
  findings: FindingExpectation[];
  ignoredEvidence?: { candidateId: string; reason: string }[];
  rejectedEvidence?: { candidateId: string; code: string }[];
  currentRejectedEvidence?: { candidateId: string; code: string }[];
  identityGaps?: string[];
  identityGapsContain?: string[];
  unmappedPaths?: string[];
  mustNotContainState?: string;
  expectSingleRecordPerIdentifier?: boolean;
  localBehaviourIsNotTheTarget?: boolean;
};

type IndexEntry = {
  caseId: string;
  kind: 'classify' | 'reconcile';
  file: string;
  executedHere: boolean;
  expectedLocal: Expectation;
  upstreamGate: { status: string; owner: string | null; requirement: string | null; executedHere: boolean };
};

type GraphRef = { document: string; specRevision: number };
type Observation = { approvedGraph: GraphRef; candidateInputs: unknown };

const index = JSON.parse(readFileSync(new URL('index.json', CORPUS), 'utf8')) as {
  corpusId: string;
  cases: IndexEntry[];
  summary: { executedHere: string[]; pendingUpstream: string[] };
};

function readCase(entry: IndexEntry): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(entry.file, CORPUS), 'utf8')) as Record<string, unknown>;
}

function graphFor(reference: GraphRef): ApprovedGraph {
  const document = JSON.parse(readFileSync(new URL(reference.document, REPOSITORY_ROOT), 'utf8')) as unknown;
  return parseApprovedGraph(document, reference.specRevision);
}

function observe(observation: Observation): AnalysisResult {
  return classify(parseCandidateInputs(observation.candidateInputs), graphFor(observation.approvedGraph));
}

function prefixOf(finding: Finding): string {
  return finding.id.slice(0, finding.id.lastIndexOf('.'));
}

function describeFindings(findings: Finding[]): FindingExpectation[] {
  return findings
    .map((finding) => ({
      idPrefix: prefixOf(finding),
      category: finding.category,
      severity: finding.severity,
      state: finding.state,
      revision: finding.revision,
    }))
    .sort((left, right) => (left.idPrefix < right.idPrefix ? -1 : left.idPrefix > right.idPrefix ? 1 : 0));
}

function expectedFindings(expectation: Expectation): FindingExpectation[] {
  return [...expectation.findings].sort((left, right) =>
    left.idPrefix < right.idPrefix ? -1 : left.idPrefix > right.idPrefix ? 1 : 0,
  );
}

const SEVERITY_RANK: Record<string, number> = { blocking: 0, warning: 1, info: 2 };

function assertSeverityOrder(findings: Finding[], caseId: string): void {
  const ranks = findings.map((finding) => SEVERITY_RANK[finding.severity]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), caseId + ': findings must stay severity ordered');
}

test('the corpus index lists every case exactly once and separates local from upstream', () => {
  const ids = index.cases.map((entry) => entry.caseId);
  assert.equal(new Set(ids).size, ids.length, 'duplicate case id in the corpus index');
  assert.deepEqual(index.summary.executedHere, ids);
  for (const entry of index.cases) {
    assert.equal(entry.executedHere, true, entry.caseId + ' must be executed by this test');
    assert.equal(entry.upstreamGate.executedHere, false, entry.caseId + ': an upstream gate is never executed here');
    if (entry.upstreamGate.status === 'pending') {
      assert.ok(entry.upstreamGate.owner, entry.caseId + ': a pending gate names its owner');
      assert.ok(entry.upstreamGate.requirement, entry.caseId + ': a pending gate states its requirement');
      assert.ok(index.summary.pendingUpstream.includes(entry.caseId));
    } else {
      assert.equal(entry.upstreamGate.status, 'none', entry.caseId + ': unknown gate status');
    }
  }
  assert.ok(index.summary.pendingUpstream.length > 0, 'the corpus records real pending upstream work');
});

test('every corpus case file matches its index entry and carries no machine-specific value', () => {
  for (const entry of index.cases) {
    const body = readCase(entry);
    assert.equal(body.caseId, entry.caseId);
    assert.equal(body.kind, entry.kind);
    const text = JSON.stringify(body);
    assert.equal(/[A-Za-z]:\\\\|\/home\/|\/Users\/|localhost|http:\/\//.test(text), false, entry.caseId);
    assert.equal(/access[_-]?token|api[_-]?key|password|secret|bearer /i.test(text), false, entry.caseId);
  }
});

for (const entry of index.cases.filter((item) => item.kind === 'classify')) {
  test('corpus classify case: ' + entry.caseId, () => {
    const body = readCase(entry) as unknown as Observation;
    const result = observe(body);
    const expectation = entry.expectedLocal;
    assert.deepEqual(result.verifiedCheckIds, expectation.verifiedCheckIds ?? [], 'verifiedCheckIds');
    assert.deepEqual(describeFindings(result.findings), expectedFindings(expectation), 'findings');
    assertSeverityOrder(result.findings, entry.caseId);
    assert.deepEqual(
      result.ignoredEvidence.map((item) => ({ candidateId: item.candidateId, reason: item.reason })),
      expectation.ignoredEvidence ?? [],
      'ignoredEvidence',
    );
    assert.deepEqual(
      result.rejectedEvidence.map((item) => ({ candidateId: item.candidateId, code: item.code })),
      expectation.rejectedEvidence ?? [],
      'rejectedEvidence',
    );
    if (expectation.identityGaps !== undefined) assert.deepEqual(result.identityGaps, expectation.identityGaps);
    for (const fragment of expectation.identityGapsContain ?? []) {
      assert.ok(
        result.identityGaps.some((gap) => gap.includes(fragment)),
        entry.caseId + ': expected a disclosed identity gap containing ' + fragment,
      );
    }
    if (expectation.unmappedPaths !== undefined) assert.deepEqual(result.unmappedPaths, expectation.unmappedPaths);
  });
}

for (const entry of index.cases.filter((item) => item.kind === 'reconcile')) {
  test('corpus reconcile case: ' + entry.caseId, () => {
    const body = readCase(entry) as unknown as {
      previousObservation: Observation;
      currentObservation: Observation;
      reconcileContext: { atRevision: number };
    };
    const previous = observe(body.previousObservation);
    const current = observe(body.currentObservation);
    const expectation = entry.expectedLocal;
    assert.deepEqual(current.verifiedCheckIds, expectation.currentVerifiedCheckIds ?? [], 'currentVerifiedCheckIds');
    assert.deepEqual(
      current.rejectedEvidence.map((item) => ({ candidateId: item.candidateId, code: item.code })),
      expectation.currentRejectedEvidence ?? [],
      'currentRejectedEvidence',
    );
    const merged = reconcileFindings(previous.findings, current.findings, {
      atRevision: body.reconcileContext.atRevision,
      verifiedCheckIds: current.verifiedCheckIds,
    });
    assert.deepEqual(describeFindings(merged), expectedFindings(expectation), 'reconciled findings');
    if (expectation.mustNotContainState !== undefined) {
      assert.equal(
        merged.some((finding) => finding.state === expectation.mustNotContainState),
        false,
        entry.caseId + ': no finding may end in state ' + expectation.mustNotContainState,
      );
    }
    if (expectation.expectSingleRecordPerIdentifier === true) {
      const ids = merged.map((finding) => finding.id);
      assert.equal(new Set(ids).size, ids.length, 'a stable identifier must not appear twice');
    }
  });
}

test('a corpus case is byte identical when its valid records arrive in another order', () => {
  const entry = index.cases.find((item) => item.caseId === 'mixed.failed-candidate-one-pass-one-fail');
  assert.ok(entry);
  const body = readCase(entry) as unknown as Observation;
  const straight = observe(body);
  const inputs = body.candidateInputs as {
    scopes: unknown[];
    snapshots: unknown[];
    evidence: { checks: unknown[] }[];
  };
  const shuffled = observe({
    approvedGraph: body.approvedGraph,
    candidateInputs: {
      ...inputs,
      scopes: [...inputs.scopes].reverse(),
      snapshots: [...inputs.snapshots].reverse(),
      evidence: inputs.evidence.map((item) => ({ ...item, checks: [...item.checks].reverse() })),
    },
  });
  assert.equal(JSON.stringify(shuffled), JSON.stringify(straight));
});

test('an inconsistent record reports the same diagnostic whatever order its checks arrive in', () => {
  const entry = index.cases.find((item) => item.caseId === 'inconsistent.pass-with-nonzero-exit');
  assert.ok(entry);
  const body = readCase(entry) as unknown as Observation;
  const inputs = body.candidateInputs as {
    evidence: { checks: { checkId: string; acceptanceIds: string[]; exitCode: number | null; result: string; evidenceRef: string }[] }[];
  };
  const second = {
    checkId: 'check.aaa',
    acceptanceIds: [],
    exitCode: 7,
    result: 'not_run',
    evidenceRef: 'runner://candidate/c.bogus/check.aaa/attempt-1',
  };
  const withBoth = (order: typeof second[]) => ({
    approvedGraph: body.approvedGraph,
    candidateInputs: { ...inputs, evidence: inputs.evidence.map((item) => ({ ...item, checks: order })) },
  });
  const forward = observe(withBoth([...inputs.evidence[0].checks, second] as typeof second[]));
  const backward = observe(withBoth([second, ...inputs.evidence[0].checks] as typeof second[]));
  assert.equal(JSON.stringify(backward), JSON.stringify(forward), 'diagnostics must not depend on check order');
  const diagnostic = forward.findings.find((finding) => finding.id.startsWith('coverage.inconsistent.'));
  assert.ok(diagnostic);
  assert.match(diagnostic.summary, /CHECK_NOT_RUN_WITH_EXIT, CHECK_PASSED_WITH_NONZERO_EXIT/);
});
