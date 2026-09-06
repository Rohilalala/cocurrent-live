/**
 * AnalysisService.classify(candidateInputs, approvedGraph) -> typed findings.
 *
 * The signature is the internal module contract frozen in docs/CONTRACTS.md. The
 * function is pure: no HTTP, database, Git or Docker import, no clock and no filesystem
 * access, so it can be exercised long before the runner or server exist.
 *
 * Three separate levels of evidence are kept apart, exactly as docs/VERIFICATION.md
 * requires. Declared-scope overlap, out-of-scope saves, stale context and touched
 * approved contracts are cheap coordination risks. Textual assembly outcomes come from
 * the runner. Only an executed check whose candidate identity still matches the observed
 * source is treated as evidence about behaviour.
 */
import type {
  ApprovedGraph,
  CandidateInputs,
  CheckExecutionEvidence,
  DeclaredScope,
  Finding,
  IgnoredEvidence,
  RejectedEvidence,
  SnapshotSummary,
  AnalysisResult,
} from './types.ts';
import type { FindingDraft } from './findings.ts';
import type { GraphIndex } from './graph.ts';
import { bindFinding, dedupeFindings } from './findings.ts';
import { contractsMatchingFile, indexGraph, mappedConsumerIds, mappedProviderIds, nodesMatchingFile } from './graph.ts';
import { findingId } from './canonical.ts';
import { AnalysisInputError } from './input.ts';
import { matchesPattern, parseFilePath, parsePathPattern, patternsOverlap, sortUnique } from './paths.ts';
import type { PathPattern } from './paths.ts';
import { evidenceCurrency, ignoredEvidence } from './evidence.ts';
import { evidenceAuthority, evidenceProblems, verificationEligibility } from './consistency.ts';

/** Statements this classifier deliberately does not make. Returned with every result. */
export const ANALYSIS_NOT_PROVEN: string[] = [
  'A declared scope overlap is a coordination risk, not a proven Git conflict.',
  'A touched approved contract identifies mapped consumers, not a proven behavioural break.',
  'An unmapped path is a visible coverage gap, not proof that nothing else is affected.',
  'Only an executed check whose candidate identity matches the current source is behavioural evidence.',
  'A self-consistent evidence record is not proof that a runner executed it; provenance stays with the server and runner.',
  'Local currency checks a bounded subset of candidate identity; complete identity validation is an upstream boundary.',
];

const MAX_SUMMARY_ITEMS = 3;

function describe(values: string[]): string {
  const shown = values.slice(0, MAX_SUMMARY_ITEMS).join(', ');
  const hidden = values.length - Math.min(values.length, MAX_SUMMARY_ITEMS);
  return hidden > 0 ? shown + ' and ' + String(hidden) + ' more' : shown;
}

function knownIds(index: GraphIndex, ids: string[]): string[] {
  return sortUnique(ids.filter((id) => index.nodesById.has(id)));
}

function parsePatterns(raw: string[]): PathPattern[] {
  const patterns: PathPattern[] = [];
  for (const value of raw) {
    const parsed = parsePathPattern(value);
    if (parsed.ok) patterns.push(parsed.value);
  }
  return patterns;
}

function scopeContextDrafts(scope: DeclaredScope, index: GraphIndex): FindingDraft[] {
  const drafts: FindingDraft[] = [];
  const declared = [...scope.taskIds, ...scope.requirementIds, ...scope.contractIds];
  const unknown = sortUnique(declared.filter((id) => !index.nodesById.has(id)));
  if (unknown.length > 0) {
    drafts.push({
      id: findingId('context.unknownid', { sessionId: scope.sessionId, ids: unknown }),
      category: 'context',
      severity: 'blocking',
      summary:
        'Session ' +
        scope.sessionId +
        ' declared ' +
        String(unknown.length) +
        ' identifier(s) that approved revision ' +
        String(index.specRevision) +
        ' does not contain (' +
        describe(unknown) +
        '). Re-resolve the intent against the approved records before starting.',
      affectedIds: knownIds(index, declared),
      paths: [],
      candidateId: null,
      evidenceRefs: [],
    });
  }
  if (scope.expectedSpecRevision !== index.specRevision) {
    drafts.push({
      id: findingId('context.declaredrevision', { sessionId: scope.sessionId }),
      category: 'context',
      severity: 'blocking',
      summary:
        'Session ' +
        scope.sessionId +
        ' declared its intent against approved revision ' +
        String(scope.expectedSpecRevision) +
        ' while revision ' +
        String(index.specRevision) +
        ' is active. Refresh the context bundle and re-resolve the intent.',
      affectedIds: knownIds(index, declared),
      paths: [],
      candidateId: null,
      evidenceRefs: [],
    });
  }
  return drafts;
}

function snapshotContextDrafts(
  snapshot: SnapshotSummary,
  scope: DeclaredScope | undefined,
  index: GraphIndex,
  epochId: string,
): FindingDraft[] {
  const drafts: FindingDraft[] = [];
  if (snapshot.epochId !== epochId) {
    drafts.push({
      id: findingId('context.epoch', { sessionId: snapshot.sessionId }),
      category: 'context',
      severity: 'blocking',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' captured source on epoch ' +
        snapshot.epochId +
        ' while the project baseline epoch is ' +
        epochId +
        '. Reconcile against the current baseline before this source can join a candidate.',
      affectedIds: scope === undefined ? [] : knownIds(index, scope.taskIds),
      paths: [],
      candidateId: null,
      evidenceRefs: [],
    });
  }
  if (snapshot.specRevision !== index.specRevision) {
    drafts.push({
      id: findingId('context.snapshotrevision', { sessionId: snapshot.sessionId }),
      category: 'context',
      severity: 'blocking',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' captured source under approved revision ' +
        String(snapshot.specRevision) +
        ' while revision ' +
        String(index.specRevision) +
        ' is active. The saved work was produced against context that is no longer authoritative.',
      affectedIds: scope === undefined ? [] : knownIds(index, scope.taskIds),
      paths: [],
      candidateId: null,
      evidenceRefs: [],
    });
  }
  if (scope === undefined) {
    drafts.push({
      id: findingId('scope.undeclared', { sessionId: snapshot.sessionId }),
      category: 'scope',
      severity: 'warning',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' saved ' +
        String(snapshot.files.length) +
        ' file(s) without a declared intent for this revision. Uncoordinated source cannot be mapped to approved records.',
      affectedIds: [],
      paths: snapshot.files.map((file) => file.path),
      candidateId: null,
      evidenceRefs: [],
    });
  } else if (snapshot.intentRevision !== scope.expectedIntentRevision) {
    drafts.push({
      id: findingId('context.intentrevision', { sessionId: snapshot.sessionId }),
      category: 'context',
      severity: 'warning',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' captured source under intent revision ' +
        String(snapshot.intentRevision) +
        ' while its declared intent is revision ' +
        String(scope.expectedIntentRevision) +
        '. The declared scope and the observed source may describe different tasks.',
      affectedIds: knownIds(index, scope.taskIds),
      paths: [],
      candidateId: null,
      evidenceRefs: [],
    });
  }
  return drafts;
}

function overlapDrafts(scopes: DeclaredScope[], index: GraphIndex): FindingDraft[] {
  const ordered = [...scopes].sort((left, right) => (left.sessionId < right.sessionId ? -1 : 1));
  const drafts: FindingDraft[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const left = ordered[i];
      const right = ordered[j];
      const leftPatterns = parsePatterns(left.plannedPaths);
      const rightPatterns = parsePatterns(right.plannedPaths);
      const pairs: string[] = [];
      const involved: string[] = [];
      for (const a of leftPatterns) {
        for (const b of rightPatterns) {
          if (!patternsOverlap(a, b)) continue;
          pairs.push(a.raw + ' vs ' + b.raw);
          involved.push(a.raw, b.raw);
        }
      }
      if (pairs.length === 0) continue;
      const sortedPairs = sortUnique(pairs);
      drafts.push({
        id: findingId('scope.overlap', { sessions: [left.sessionId, right.sessionId], pairs: sortedPairs }),
        category: 'scope',
        severity: 'warning',
        summary:
          'Declared scopes of sessions ' +
          left.sessionId +
          ' and ' +
          right.sessionId +
          ' can select the same files (' +
          describe(sortedPairs) +
          '). Coordination risk: agree ownership or split the paths. This is not a proven Git conflict; only private assembly can establish that.',
        affectedIds: knownIds(index, [...left.taskIds, ...right.taskIds, ...left.contractIds, ...right.contractIds]),
        paths: sortUnique(involved),
        candidateId: null,
        evidenceRefs: [],
      });
    }
  }
  return drafts;
}

type ObservedClassification = {
  drafts: FindingDraft[];
  unmappedPaths: string[];
};

function observedDrafts(
  snapshot: SnapshotSummary,
  scope: DeclaredScope | undefined,
  index: GraphIndex,
): ObservedClassification {
  const drafts: FindingDraft[] = [];
  const declaredPatterns = scope === undefined ? [] : parsePatterns(scope.plannedPaths);
  const outOfScope: string[] = [];
  const unmapped: string[] = [];
  const touchedByContract = new Map<string, string[]>();
  for (const file of [...snapshot.files].sort((left, right) => (left.path < right.path ? -1 : 1))) {
    const parsed = parseFilePath(file.path);
    if (!parsed.ok) continue;
    const observed = parsed.value;
    if (scope !== undefined && !declaredPatterns.some((pattern) => matchesPattern(pattern, observed))) {
      outOfScope.push(file.path);
    }
    const matchedNodes = nodesMatchingFile(index, observed);
    if (matchedNodes.length === 0) unmapped.push(file.path);
    for (const contractId of contractsMatchingFile(index, observed)) {
      const existing = touchedByContract.get(contractId);
      if (existing === undefined) touchedByContract.set(contractId, [file.path]);
      else existing.push(file.path);
    }
  }
  if (outOfScope.length > 0) {
    const paths = sortUnique(outOfScope);
    drafts.push({
      id: findingId('scope.outofscope', { sessionId: snapshot.sessionId, paths }),
      category: 'scope',
      severity: 'warning',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' saved ' +
        String(paths.length) +
        ' file(s) outside its declared scope (' +
        describe(paths) +
        '). Either widen the declared intent or move the change to its owner.',
      affectedIds: scope === undefined ? [] : knownIds(index, scope.taskIds),
      paths,
      candidateId: null,
      evidenceRefs: [],
    });
  }
  for (const contractId of [...touchedByContract.keys()].sort()) {
    const paths = sortUnique(touchedByContract.get(contractId) ?? []);
    const consumers = mappedConsumerIds(index, contractId);
    const providers = mappedProviderIds(index, contractId);
    drafts.push({
      id: findingId('contract.touched', { sessionId: snapshot.sessionId, contractId, paths }),
      category: 'contract',
      severity: 'warning',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' saved ' +
        String(paths.length) +
        ' file(s) mapped to approved contract ' +
        contractId +
        ' (' +
        describe(paths) +
        '). Mapped consumers: ' +
        (consumers.length === 0 ? 'none recorded' : describe(consumers)) +
        '. Mapped providers: ' +
        (providers.length === 0 ? 'none recorded' : describe(providers)) +
        '. Alert only: an executed contract check is required before claiming a behavioural break, and a contract revision needs lead approval.',
      affectedIds: sortUnique([contractId, ...consumers, ...providers]),
      paths,
      candidateId: null,
      evidenceRefs: [],
    });
  }
  if (unmapped.length > 0) {
    const paths = sortUnique(unmapped);
    drafts.push({
      id: findingId('scope.unmapped', { sessionId: snapshot.sessionId, paths }),
      category: 'scope',
      severity: 'info',
      summary:
        'Session ' +
        snapshot.sessionId +
        ' saved ' +
        String(paths.length) +
        ' file(s) that no approved record maps (' +
        describe(paths) +
        '). These stay an explicit coverage gap; analysis makes no claim about them.',
      affectedIds: [],
      paths,
      candidateId: null,
      evidenceRefs: [],
    });
  }
  return { drafts, unmappedPaths: sortUnique(unmapped) };
}

/**
 * A record that contradicts itself is a defect in whatever produced it. It is surfaced as
 * an explicit, non-authoritative blocking diagnostic and none of its check outcomes are
 * used, so it can neither verify a check nor resolve a failure.
 */
function inconsistentEvidenceDraft(evidence: CheckExecutionEvidence): FindingDraft {
  const problems = evidenceProblems(evidence);
  const codes = sortUnique(problems.map((problem) => problem.code));
  return {
    id: findingId('coverage.inconsistent', { candidateId: evidence.candidateId, codes }),
    category: 'coverage',
    severity: 'blocking',
    summary:
      'Evidence for candidate ' +
      evidence.candidateId +
      ' contradicts itself (' +
      describe(codes) +
      '): ' +
      problems[0].detail +
      ' It is not authoritative, verifies no check and resolves no finding; the producing component must be fixed.',
    affectedIds: sortUnique(evidence.checks.map((check) => check.checkId)),
    paths: [],
    candidateId: evidence.candidateId,
    evidenceRefs: sortUnique(evidence.checks.map((check) => check.evidenceRef)),
  };
}

function evidenceDrafts(evidence: CheckExecutionEvidence, index: GraphIndex): FindingDraft[] {
  const drafts: FindingDraft[] = [];
  const digest = evidence.checkProfileDigest.slice(0, 12);
  const authority = evidenceAuthority(evidence.status);
  if (evidence.status === 'conflict') {
    drafts.push({
      id: findingId('assembly.conflict', { snapshotHashes: [...evidence.snapshotHashes].sort() }),
      category: 'assembly',
      severity: 'blocking',
      summary:
        'Private assembly of candidate ' +
        evidence.candidateId +
        ' reported a textual conflict, so this exact combination cannot be produced automatically.',
      affectedIds: [],
      paths: [],
      candidateId: evidence.candidateId,
      evidenceRefs: sortUnique(evidence.checks.map((check) => check.evidenceRef)),
    });
  }
  if (evidence.status === 'setup_required') {
    drafts.push({
      id: findingId('coverage.setup', { profile: evidence.checkProfileDigest }),
      category: 'coverage',
      severity: 'warning',
      summary:
        'Candidate ' +
        evidence.candidateId +
        ' reported setup_required for check profile ' +
        digest +
        '. Approved context is still available; no check result exists yet.',
      affectedIds: [],
      paths: [],
      candidateId: evidence.candidateId,
      evidenceRefs: [],
    });
  }
  if (evidence.excludedSessions.length > 0 || evidence.status === 'incomplete') {
    const excluded = sortUnique(evidence.excludedSessions);
    drafts.push({
      id: findingId('coverage.excluded', { sessions: excluded }),
      category: 'coverage',
      severity: 'warning',
      summary:
        'Candidate ' +
        evidence.candidateId +
        ' excluded ' +
        String(excluded.length) +
        ' expected session(s) (' +
        (excluded.length === 0 ? 'unnamed' : describe(excluded)) +
        '), so its outcome cannot be shown as a project-wide result.',
      affectedIds: [],
      paths: [],
      candidateId: evidence.candidateId,
      evidenceRefs: [],
    });
  }
  if (authority === 'non_final') return drafts;
  for (const check of [...evidence.checks].sort((left, right) => (left.checkId < right.checkId ? -1 : 1))) {
    if (authority !== 'authoritative' && check.result !== 'not_run') continue;
    const acceptanceIds = sortUnique([...check.acceptanceIds, ...(index.acceptancesFor.get(check.checkId) ?? [])]);
    if (check.result === 'failed') {
      drafts.push({
        id: findingId('test.failed', { checkId: check.checkId, acceptanceIds }),
        category: 'test',
        severity: 'blocking',
        summary:
          'Check ' +
          check.checkId +
          ' failed with exit ' +
          String(check.exitCode) +
          ' for candidate ' +
          evidence.candidateId +
          ' (approved revision ' +
          String(evidence.specRevision) +
          ', profile ' +
          digest +
          ', image ' +
          evidence.runnerImageDigest +
          '). Executed evidence covering ' +
          (acceptanceIds.length === 0 ? 'no mapped acceptance record' : describe(acceptanceIds)) +
          '.',
        affectedIds: sortUnique([check.checkId, ...acceptanceIds]),
        paths: [],
        candidateId: evidence.candidateId,
        evidenceRefs: [check.evidenceRef],
      });
    }
    if (check.result === 'not_run') {
      drafts.push({
        id: findingId('coverage.notrun', { checkId: check.checkId, acceptanceIds }),
        category: 'coverage',
        severity: 'warning',
        summary:
          'Check ' +
          check.checkId +
          ' did not execute for candidate ' +
          evidence.candidateId +
          ', so ' +
          (acceptanceIds.length === 0 ? 'its acceptance mapping' : describe(acceptanceIds)) +
          ' has no current evidence. A missing prerequisite is not a pass.',
        affectedIds: sortUnique([check.checkId, ...acceptanceIds]),
        paths: [],
        candidateId: evidence.candidateId,
        evidenceRefs: [check.evidenceRef],
      });
    }
  }
  return drafts;
}

/**
 * Classify one observation of a project against one approved specification revision.
 *
 * Deterministic: the returned object depends only on the values of the arguments, never
 * on their array order, and repeated calls produce identical output.
 */
export function classify(candidateInputs: CandidateInputs, approvedGraph: ApprovedGraph): AnalysisResult {
  if (candidateInputs.projectId !== approvedGraph.projectId) {
    throw new AnalysisInputError(
      'PROJECT_MISMATCH',
      '/projectId',
      'Observed inputs belong to project ' +
        candidateInputs.projectId +
        ' but the approved graph belongs to ' +
        approvedGraph.projectId +
        '.',
    );
  }
  const index = indexGraph(approvedGraph);
  const revision = approvedGraph.specRevision;
  const scopeBySession = new Map<string, DeclaredScope>();
  for (const scope of candidateInputs.scopes) scopeBySession.set(scope.sessionId, scope);

  const drafts: FindingDraft[] = [];
  for (const scope of [...candidateInputs.scopes].sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1))) {
    drafts.push(...scopeContextDrafts(scope, index));
  }
  drafts.push(...overlapDrafts(candidateInputs.scopes, index));

  const unmappedPaths: string[] = [];
  for (const snapshot of [...candidateInputs.snapshots].sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1))) {
    const scope = scopeBySession.get(snapshot.sessionId);
    drafts.push(...snapshotContextDrafts(snapshot, scope, index, candidateInputs.epochId));
    const observed = observedDrafts(snapshot, scope, index);
    drafts.push(...observed.drafts);
    unmappedPaths.push(...observed.unmappedPaths);
  }

  const ignored: IgnoredEvidence[] = [];
  const rejected: RejectedEvidence[] = [];
  const identityGaps: string[] = [];
  const verifiedCheckIds: string[] = [];
  for (const evidence of [...candidateInputs.evidence].sort((a, b) => (a.candidateId < b.candidateId ? -1 : 1))) {
    const currency = evidenceCurrency(evidence, {
      epochId: candidateInputs.epochId,
      specRevision: revision,
      activeCheckProfileDigest: candidateInputs.activeCheckProfileDigest,
      activeRunnerImageDigest: candidateInputs.activeRunnerImageDigest ?? null,
      snapshots: candidateInputs.snapshots,
    });
    const skipped = ignoredEvidence(evidence, currency);
    if (skipped !== null) {
      ignored.push(skipped);
      continue;
    }
    if (currency.current) identityGaps.push(...currency.identityGaps);
    const eligibility = verificationEligibility(evidence);
    if (!eligibility.eligible) {
      rejected.push({ candidateId: evidence.candidateId, code: eligibility.code, detail: eligibility.detail });
    }
    if (!eligibility.eligible && eligibility.code === 'INCONSISTENT_EVIDENCE') {
      drafts.push(inconsistentEvidenceDraft(evidence));
      continue;
    }
    drafts.push(...evidenceDrafts(evidence, index));
    if (!eligibility.eligible) continue;
    for (const check of evidence.checks) {
      if (check.result === 'passed' && check.exitCode === 0) verifiedCheckIds.push(check.checkId);
    }
  }

  const findings: Finding[] = dedupeFindings(drafts.map((draft) => bindFinding(draft, revision)));
  return {
    specRevision: revision,
    findings,
    verifiedCheckIds: sortUnique(verifiedCheckIds),
    unmappedPaths: sortUnique(unmappedPaths),
    ignoredEvidence: ignored,
    rejectedEvidence: rejected,
    identityGaps,
    notProven: ANALYSIS_NOT_PROVEN,
  };
}
