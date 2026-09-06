/**
 * Public surface of @cocurrent/analysis.
 *
 * Everything exported here is a pure function or a type. The package deliberately has no
 * dependency, no transport import and no filesystem access, so packages/analysis can be
 * exercised before apps/server, apps/runner and the FND-01 workspace bootstrap exist.
 */
export type {
  AnalysisResult,
  ApprovedGraph,
  CandidateInputs,
  CandidateStatus,
  CheckExecutionEvidence,
  CheckOutcome,
  DeclaredScope,
  EdgeType,
  Finding,
  GraphEdge,
  GraphNode,
  IgnoredEvidence,
  IgnoredEvidenceReason,
  NodeKind,
  RejectedEvidence,
  SnapshotSummary,
} from './types.ts';

export { ANALYSIS_NOT_PROVEN, classify } from './classify.ts';
export { MAX_PATHS_PER_FINDING, bindFinding, dedupeFindings, reconcileFindings, sortFindings } from './findings.ts';
export type { FindingDraft, ReconcileContext } from './findings.ts';
export { currentSnapshotHashes, evidenceCurrency, ignoredEvidence } from './evidence.ts';
export {
  assertConsistentEvidence,
  evidenceAuthority,
  evidenceProblems,
  verificationEligibility,
} from './consistency.ts';
export type {
  EvidenceAuthority,
  EvidenceProblem,
  EvidenceProblemCode,
  VerificationEligibility,
} from './consistency.ts';
export type { CurrencyContext, EvidenceCurrency } from './evidence.ts';
export {
  contractsMatchingFile,
  indexGraph,
  mappedConsumerIds,
  mappedProviderIds,
  nodesMatchingFile,
} from './graph.ts';
export type { GraphIndex, GraphPathProblem } from './graph.ts';
export {
  AnalysisInputError,
  parseApprovedGraph,
  parseCandidateInputs,
  parseCheckExecutionEvidence,
  parseDeclaredScope,
  parseGraphEdge,
  parseGraphNode,
  parseSnapshotSummary,
} from './input.ts';
export { CanonicalError, canonicalJson, findingId, sha256Hex } from './canonical.ts';
export type { CanonicalValue } from './canonical.ts';
export { matchesPattern, parseFilePath, parsePathPattern, patternsOverlap, sortUnique } from './paths.ts';
export type { PathParse, PathPattern, PathProblemCode } from './paths.ts';
