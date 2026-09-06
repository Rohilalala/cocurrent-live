/**
 * Executes the portable conformance corpus in fixtures/conformance.
 *
 * The corpus is plain JSON: it imports nothing from this package and installs nothing, so
 * Aditya's shared-validator tests and Aditya 2's future runner boundary can read the same
 * files. This test asserts the `expectedLocal` half of each case, which is the behaviour
 * packages/analysis executes today.
 *
 * Four gates that were `pending` are now `closed` and executed here, because the enforcing
 * implementation actually runs: the two identity gates through the shared candidate
 * identity helpers, and the two clearance gates through the shared `decideFailureClearing`
 * reached by `matchFailureClearances`. A gate is marked closed ONLY when this file
 * exercises that implementation; an identity check is still not execution provenance, and
 * persisting a cleared transition remains server work that is neither implemented nor
 * claimed here.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchFailureClearances } from '@cocurrent/contracts';
import type { ClearanceRecord, ExecutionEvidence, RunnerJob, CheckProfile } from '@cocurrent/contracts';
import { classify } from '../src/classify.js';
import { reconcileFindings } from '../src/findings.js';
import { AnalysisInputError, parseApprovedGraph, parseCandidateInputs } from '../src/input.js';
import type { AnalysisResult, ApprovedGraph, Finding } from '../src/types.js';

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
  ignoredEvidence?: { candidateDigest: string; reason: string }[];
  rejectedEvidence?: { candidateDigest: string; code: string }[];
  currentRejectedEvidence?: { candidateDigest: string; code: string }[];
  identityGaps?: string[];
  unmappedPaths?: string[];
  mustNotContainState?: string;
  expectSingleRecordPerIdentifier?: boolean;
  /** Reasons the shared decision must give for refusing to clear the prior failure. */
  clearanceRefusalCodes?: string[];
  /**
   * The case is refused at the INPUT boundary and never classified. Stronger than an
   * ignored-evidence row: the inputs themselves cannot describe a candidate identity.
   */
  inputRefusal?: { code: string; path: string; detailContains: string };
};

type IndexEntry = {
  caseId: string;
  kind: 'classify' | 'reconcile';
  file: string;
  executedHere: boolean;
  expectedLocal: Expectation;
  upstreamGate: {
    status: string;
    owner: string | null;
    requirement: string | null;
    executedHere: boolean;
    closedBy?: string;
  };
};

type GraphRef = { document: string; specRevision: number };
type Observation = { approvedGraph: GraphRef; candidateInputs: unknown };

type ClearanceRequest = {
  failureFindingIdPrefix: string;
  failure: {
    candidateDigest: string;
    attemptId: string;
    failedCheckIds: string[];
    uncoveredAcceptanceIds: string[];
    excludedSessions: string[];
  };
  selection: {
    candidateDigest: string;
    attemptId: string;
    includedSessionIds: string[];
    excludedSessionIds: string[];
  };
  failureVersion: number;
  persistedVersion: number;
  ordinal: number;
  currentOrdinal: number;
};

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

function describeFindings(findings: readonly Finding[]): FindingExpectation[] {
  return findings
    .map((finding) => ({
      idPrefix: prefixOf(finding),
      category: finding.category,
      severity: finding.severity,
      state: finding.state,
      revision: finding.revision,
    }))
    .toSorted((left, right) => (left.idPrefix < right.idPrefix ? -1 : left.idPrefix > right.idPrefix ? 1 : 0));
}

function expectedFindings(expectation: Expectation): FindingExpectation[] {
  return [...expectation.findings].toSorted((left, right) =>
    left.idPrefix < right.idPrefix ? -1 : left.idPrefix > right.idPrefix ? 1 : 0,
  );
}

const SEVERITY_RANK: Record<string, number> = { blocking: 0, warning: 1, info: 2 };

function assertSeverityOrder(findings: readonly Finding[], caseId: string): void {
  const ranks = findings.map((finding) => SEVERITY_RANK[finding.severity]);
  assert.deepEqual(
    ranks,
    [...ranks].toSorted((a, b) => (a ?? 0) - (b ?? 0)),
    caseId + ': findings must stay severity ordered',
  );
}

/** Source position a job describes: approved revision plus per-session snapshot sequence. */
function positionOf(job: RunnerJob): { specRevision: number; sequences: Record<string, number> } {
  const sequences: Record<string, number> = {};
  for (const participant of job.participants) sequences[participant.sessionId] = participant.sequence;
  return { specRevision: job.specRevision, sequences };
}

test('the corpus index lists every case exactly once and separates local from upstream', () => {
  const ids = index.cases.map((entry) => entry.caseId);
  assert.equal(new Set(ids).size, ids.length, 'duplicate case id in the corpus index');
  assert.deepEqual(index.summary.executedHere, ids);
  for (const entry of index.cases) {
    assert.equal(entry.executedHere, true, entry.caseId + ' must be executed by this test');
    if (entry.upstreamGate.status === 'pending') {
      assert.equal(entry.upstreamGate.executedHere, false, entry.caseId + ': a pending gate is never executed here');
      assert.ok(entry.upstreamGate.owner, entry.caseId + ': a pending gate names its owner');
      assert.ok(entry.upstreamGate.requirement, entry.caseId + ': a pending gate states its requirement');
      assert.ok(index.summary.pendingUpstream.includes(entry.caseId));
    } else if (entry.upstreamGate.status === 'closed') {
      // A gate may only be recorded closed when this file exercises the implementation
      // that enforces it, and must name what closed it.
      assert.equal(entry.upstreamGate.executedHere, true, entry.caseId + ': a closed gate is executed here');
      assert.ok(entry.upstreamGate.closedBy, entry.caseId + ': a closed gate names what closed it');
      assert.equal(index.summary.pendingUpstream.includes(entry.caseId), false, entry.caseId);
    } else {
      assert.equal(entry.upstreamGate.status, 'none', entry.caseId + ': unknown gate status');
      assert.equal(entry.upstreamGate.executedHere, false, entry.caseId);
    }
  }
  // Every gate this corpus tracked is now closed. That is a statement about THESE four
  // identity and clearance gates only; runner provenance, containment and image
  // immutability remain pending with named owners in fixtures/trusted-check/index.json.
  assert.deepEqual(index.summary.pendingUpstream, []);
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
    const expectation = entry.expectedLocal;

    const refusal = expectation.inputRefusal;
    if (refusal !== undefined) {
      // Refused before classification: these inputs cannot describe a candidate identity
      // at all, so there is no evidence row to ignore and no finding to report.
      assert.throws(
        () => observe(body),
        (error: unknown) => {
          assert.ok(error instanceof AnalysisInputError, entry.caseId + ': expected a typed input refusal');
          assert.equal(error.code, refusal.code, entry.caseId);
          assert.equal(error.path, refusal.path, entry.caseId);
          assert.match(error.message, new RegExp(refusal.detailContains.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
          return true;
        },
      );
      return;
    }

    const result = observe(body);
    assert.deepEqual(result.verifiedCheckIds, expectation.verifiedCheckIds ?? [], 'verifiedCheckIds');
    assert.deepEqual(describeFindings(result.findings), expectedFindings(expectation), 'findings');
    assertSeverityOrder(result.findings, entry.caseId);
    assert.deepEqual(
      result.ignoredEvidence.map((item) => ({ candidateDigest: item.candidateDigest, reason: item.reason })),
      expectation.ignoredEvidence ?? [],
      'ignoredEvidence',
    );
    assert.deepEqual(
      result.rejectedEvidence.map((item) => ({ candidateDigest: item.candidateDigest, code: item.code })),
      expectation.rejectedEvidence ?? [],
      'rejectedEvidence',
    );
    if (expectation.identityGaps !== undefined) assert.deepEqual(result.identityGaps, expectation.identityGaps);
    if (expectation.unmappedPaths !== undefined) assert.deepEqual(result.unmappedPaths, expectation.unmappedPaths);
  });
}

for (const entry of index.cases.filter((item) => item.kind === 'reconcile')) {
  test('corpus reconcile case: ' + entry.caseId, () => {
    const body = readCase(entry) as unknown as {
      previousObservation: Observation;
      currentObservation: Observation;
      reconcileContext: { atRevision: number };
      clearanceRequest?: ClearanceRequest;
    };
    const previous = observe(body.previousObservation);
    const current = observe(body.currentObservation);
    const expectation = entry.expectedLocal;
    assert.deepEqual(current.verifiedCheckIds, expectation.currentVerifiedCheckIds ?? [], 'currentVerifiedCheckIds');
    assert.deepEqual(
      current.rejectedEvidence.map((item) => ({ candidateDigest: item.candidateDigest, code: item.code })),
      expectation.currentRejectedEvidence ?? [],
      'currentRejectedEvidence',
    );

    const currentInputs = body.currentObservation.candidateInputs as {
      job: RunnerJob;
      approvedProfile: CheckProfile;
      evidence: ExecutionEvidence[];
    };
    const currentEvidence = currentInputs.evidence[0];
    const persistedVersions: Record<string, number> = {};
    let clearances: readonly ClearanceRecord[] = [];

    const request = body.clearanceRequest;
    if (request !== undefined && currentEvidence !== undefined) {
      const failing = previous.findings.find((finding) => finding.id.startsWith(request.failureFindingIdPrefix + '.'));
      assert.ok(failing, entry.caseId + ': the previous observation must contain the failure being decided');
      persistedVersions[failing.id] = request.persistedVersion;
      const position = positionOf(currentInputs.job);
      const match = matchFailureClearances({
        evidence: currentEvidence,
        job: currentInputs.job,
        profile: currentInputs.approvedProfile,
        ordering: {
          attemptId: currentEvidence.attemptId,
          ordinal: request.ordinal,
          currentOrdinal: request.currentOrdinal,
        },
        evidencePosition: position,
        currentPosition: position,
        cases: [
          {
            identity: { findingId: failing.id, version: request.failureVersion },
            persistedVersion: request.persistedVersion,
            failure: request.failure,
            selection: request.selection,
          },
        ],
      });
      assert.equal(match.ok, true, entry.caseId + ': the clearance inputs must be well formed');
      if (!match.ok) throw new Error('unreachable');
      const record = match.records[0];
      assert.ok(record);
      const codes = record.reasons.map((reason) => reason.code);
      for (const expected of expectation.clearanceRefusalCodes ?? []) {
        assert.ok(codes.includes(expected), entry.caseId + ': expected refusal ' + expected + ', got ' + codes.join(', '));
      }
      assert.equal(record.cleared, false, entry.caseId + ': this attempt must not clear the prior failure');
      assert.deepEqual(match.approved, [], entry.caseId + ': nothing is approved, so nothing may be applied');
      clearances = match.approved;
    }

    const merged = reconcileFindings(previous.findings, current.findings, {
      atRevision: body.reconcileContext.atRevision,
      clearances,
      persistedVersions,
      currentCandidateDigest: currentEvidence?.candidateDigest ?? 'a'.repeat(64),
      currentAttemptId: currentEvidence?.attemptId ?? 'attempt.none',
      currentOrdinal: request?.currentOrdinal ?? 1,
    });
    assert.deepEqual(describeFindings(merged.findings), expectedFindings(expectation), 'reconciled findings');
    assert.deepEqual(merged.refusedClearances, [], entry.caseId + ': no clearance was supplied to be refused locally');
    if (expectation.mustNotContainState !== undefined) {
      assert.equal(
        merged.findings.some((finding) => finding.state === expectation.mustNotContainState),
        false,
        entry.caseId + ': no finding may end in state ' + expectation.mustNotContainState,
      );
    }
    if (expectation.expectSingleRecordPerIdentifier === true) {
      const ids = merged.findings.map((finding) => finding.id);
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
      scopes: [...inputs.scopes].toReversed(),
      snapshots: [...inputs.snapshots].toReversed(),
      evidence: inputs.evidence.map((item) => ({ ...item, checks: [...item.checks].toReversed() })),
    },
  });
  assert.equal(JSON.stringify(shuffled), JSON.stringify(straight));
});

test('an inconsistent record reports the same diagnostic whatever order its checks arrive in', () => {
  const entry = index.cases.find((item) => item.caseId === 'inconsistent.pass-with-nonzero-exit');
  assert.ok(entry);
  const body = readCase(entry) as unknown as Observation;
  const inputs = body.candidateInputs as {
    evidence: {
      checks: { checkId: string; acceptanceIds: string[]; exitCode: number | null; result: string; evidenceRef: string }[];
    }[];
  };
  const second = {
    checkId: 'check.aaa',
    acceptanceIds: [],
    exitCode: 7,
    result: 'not_run',
    evidenceRef: 'runner://candidate/c.bogus/check.aaa/attempt-1',
  };
  const withBoth = (order: (typeof second)[]) => ({
    approvedGraph: body.approvedGraph,
    candidateInputs: { ...inputs, evidence: inputs.evidence.map((item) => ({ ...item, checks: order })) },
  });
  const first = inputs.evidence[0];
  assert.ok(first);
  const forward = observe(withBoth([...first.checks, second] as (typeof second)[]));
  const backward = observe(withBoth([second, ...first.checks] as (typeof second)[]));
  assert.equal(JSON.stringify(backward), JSON.stringify(forward), 'diagnostics must not depend on check order');
  const diagnostic = forward.findings.find((finding) => finding.id.startsWith('coverage.inconsistent.'));
  assert.ok(diagnostic);
  // Codes are the shared ones now: NOT_RUN_WITH_EXIT replaces CHECK_NOT_RUN_WITH_EXIT and
  // PASSED_WITHOUT_ZERO_EXIT replaces CHECK_PASSED_WITH_NONZERO_EXIT. The property under
  // test is unchanged: the diagnostic is sorted, so it does not depend on arrival order.
  assert.match(diagnostic.summary, /NOT_RUN_WITH_EXIT/);
  assert.match(diagnostic.summary, /UNAPPROVED_CHECK|PASSED_WITHOUT/);
});
