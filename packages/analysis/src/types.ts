/**
 * Analysis input and output types.
 *
 * Every type here is a strict subset or direct reuse of an approved wire object in
 * specs/protocol.schema.json (Snapshot, Candidate, Intent, Finding) or of the approved
 * requirements graph in specs/requirements.schema.json. No new wire payload is invented;
 * fields that analysis does not read are simply omitted from the local view.
 */

/** Node kinds of specs/requirements.schema.json. */
export type NodeKind =
  | 'requirement'
  | 'component'
  | 'contract'
  | 'constraint'
  | 'decision'
  | 'task'
  | 'acceptance'
  | 'check';

/** Edge types of specs/relations.json. */
export type EdgeType =
  | 'implements'
  | 'affects'
  | 'depends_on'
  | 'provides'
  | 'consumes'
  | 'governed_by'
  | 'accepted_by'
  | 'verified_by';

/** Subset of a requirements graph node that deterministic analysis reads. */
export type GraphNode = {
  id: string;
  kind: NodeKind;
  title: string;
  paths: string[];
  tags: string[];
  details: {
    contractText: string;
    checkProfileId: string;
    acceptanceText: string;
  };
};

/** Subset of a requirements graph edge that deterministic analysis reads. */
export type GraphEdge = {
  from: string;
  type: EdgeType;
  to: string;
};

/**
 * An approved specification revision. `specRevision` is the server-assigned approved
 * revision (protocol Snapshot.specRevision), not the proposal `baseRevision` field of a
 * requirements document.
 */
export type ApprovedGraph = {
  projectId: string;
  specRevision: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
};

/** Protocol Intent plus the session that declared it. */
export type DeclaredScope = {
  sessionId: string;
  taskIds: string[];
  requirementIds: string[];
  contractIds: string[];
  plannedPaths: string[];
  expectedSpecRevision: number;
  expectedIntentRevision: number;
};

/** Strict subset of protocol Snapshot; blob digests/sizes/modes are not read here. */
export type SnapshotSummary = {
  sessionId: string;
  epochId: string;
  sequence: number;
  specRevision: number;
  intentRevision: number;
  manifestHash: string;
  files: { path: string; operation: 'upsert' | 'delete' }[];
};

/** Protocol Candidate.status. */
export type CandidateStatus =
  | 'queued'
  | 'assembling'
  | 'conflict'
  | 'checking'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'superseded'
  | 'incomplete'
  | 'setup_required';

/** One executed check inside a runner attempt. */
export type CheckOutcome = {
  checkId: string;
  acceptanceIds: string[];
  exitCode: number | null;
  result: 'passed' | 'failed' | 'not_run';
  evidenceRef: string;
};

/**
 * What apps/runner returns to analysis after an attempt. The identity fields are exactly
 * the protocol Candidate identity fields; analysis never re-derives them.
 */
export type CheckExecutionEvidence = {
  candidateId: string;
  epochId: string;
  specRevision: number;
  snapshotHashes: string[];
  checkProfileDigest: string;
  runnerImageDigest: string;
  status: CandidateStatus;
  excludedSessions: string[];
  checks: CheckOutcome[];
};

/** Observed coordination state for one classification call. */
export type CandidateInputs = {
  projectId: string;
  epochId: string;
  activeCheckProfileDigest: string | null;
  /**
   * Runner image digest of the approved check profile. Optional in the provisional input:
   * when absent, analysis cannot compare candidate image identity and says so through
   * AnalysisResult.identityGaps instead of assuming it matches.
   */
  activeRunnerImageDigest?: string | null;
  scopes: DeclaredScope[];
  snapshots: SnapshotSummary[];
  evidence: CheckExecutionEvidence[];
};

/** protocol.schema.json#/$defs/Finding, reproduced exactly. */
export type Finding = {
  id: string;
  category: 'scope' | 'context' | 'assembly' | 'contract' | 'test' | 'coverage';
  severity: 'info' | 'warning' | 'blocking';
  summary: string;
  affectedIds: string[];
  paths: string[];
  candidateId: string | null;
  revision: number;
  evidenceRefs: string[];
  state: 'open' | 'resolved' | 'historical';
};

export type IgnoredEvidenceReason =
  | 'EPOCH_MISMATCH'
  | 'SPEC_REVISION_MISMATCH'
  | 'PROFILE_DIGEST_MISMATCH'
  | 'RUNNER_IMAGE_MISMATCH'
  | 'SNAPSHOT_SET_MISMATCH';

/** Evidence that exists but cannot describe the current source; kept visible, never applied. */
export type IgnoredEvidence = {
  candidateId: string;
  reason: IgnoredEvidenceReason;
  detail: string;
};

/** Evidence whose identity is current but which cannot act as an authoritative result. */
export type RejectedEvidence = {
  candidateId: string;
  code: 'INCONSISTENT_EVIDENCE' | 'NON_FINAL_STATUS' | 'COVERAGE_LIMITED';
  detail: string;
};

export type AnalysisResult = {
  specRevision: number;
  findings: Finding[];
  /**
   * Check ids proven by a self-consistent, completed candidate that matches the current
   * source and excluded no expected participant. Nothing else may enter this list.
   */
  verifiedCheckIds: string[];
  unmappedPaths: string[];
  /** Evidence whose candidate identity does not describe the current source. */
  ignoredEvidence: IgnoredEvidence[];
  /** Current evidence that is contradictory, not final, or covers only a subset. */
  rejectedEvidence: RejectedEvidence[];
  /** Parts of candidate identity this call could not check locally. */
  identityGaps: string[];
  notProven: string[];
};
