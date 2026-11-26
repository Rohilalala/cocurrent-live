/**
 * Public surface of @cocurrent/analysis.
 *
 * Everything exported here is a pure function or a type. The package has no transport
 * import, no filesystem access and no clock; its only dependency is @cocurrent/contracts,
 * which supplies the approved shared identity, evidence and clearance contracts.
 *
 * Shared types are re-exported through ./types.js so a consumer of this package does not
 * have to guess which of two packages owns `ExecutionEvidence`. There is exactly one
 * definition and it is the shared one.
 */
export type {
  AnalysisResult,
  ApprovedGraph,
  CandidateInputs,
  CandidateStatus,
  CheckOutcome,
  CheckProfile,
  DeclaredScope,
  EdgeType,
  ExecutionEvidence,
  Finding,
  GraphEdge,
  GraphNode,
  IgnoredEvidence,
  IgnoredEvidenceReason,
  NodeKind,
  RejectedEvidence,
  RunnerJob,
  RunnerJobParticipant,
  SnapshotSummary,
} from './types.js';

export { ANALYSIS_NOT_PROVEN, classify } from './classify.js';
export {
  contributionView,
  coversPath,
  scopeDifference,
  scopeDigest,
  scopeEntries,
} from './scope.js';
export type { ScopeEntry } from './scope.js';
export { buildEvidence as demoExecutionEvidence, projectDemoStatus } from './projection.js';
export { MAX_DETAIL_CODE_POINTS, renderDemoStatus } from './render-demo-status.js';
export type {
  DemoCheckResult,
  DemoCurrentIdentity,
  DemoNonCurrentReason,
  DemoProjection,
  DemoRunnerResult,
  DemoSourcePosition,
  DemoState,
  ProjectDemoStatusInput,
} from './projection.js';
export {
  MAX_PATHS_PER_FINDING,
  bindFinding,
  candidateRef,
  dedupeFindings,
  reconcileFindings,
  sortFindings,
} from './findings.js';
export type {
  ClearanceRefusalCode,
  FindingDraft,
  ReconcileContext,
  ReconcileResult,
  RefusedClearance,
} from './findings.js';
export { currentSnapshotHashes, evidenceCurrency, ignoredEvidence } from './evidence.js';
export type { CurrencyContext, EvidenceCurrency } from './evidence.js';
export {
  assertConsistentEvidence,
  evidenceAuthority,
  evidenceProblems,
  verificationEligibility,
} from './consistency.js';
export type {
  EvidenceAuthority,
  EvidenceProblem,
  LocalEvidenceProblemCode,
  VerificationEligibility,
} from './consistency.js';
export {
  approvedRecordsBearingOnCheck,
  contractsMatchingFile,
  indexGraph,
  mappedConsumerIds,
  mappedProviderIds,
  nodesMatchingFile,
} from './graph.js';
export type { GraphIndex, GraphPathProblem } from './graph.js';
export {
  AnalysisInputError,
  parseApprovedGraph,
  parseCandidateInputs,
  parseDeclaredScope,
  parseExecutionEvidence,
  parseGraphEdge,
  parseGraphNode,
  parseSnapshotSummary,
} from './input.js';
export { CanonicalError, FINDING_ID_HASH_LENGTH, canonicalJson, findingId, sha256Hex } from './canonical.js';
export type { CanonicalValue } from './canonical.js';
export { matchesPattern, parseFilePath, parsePathPattern, patternsOverlap, sortUnique } from './paths.js';
export type { PathParse, PathPattern, PathProblemCode } from './paths.js';
