/**
 * Analysis input and output types.
 *
 * Every type here is a strict subset or direct reuse of an approved wire object in
 * specs/protocol.schema.json (Snapshot, Candidate, Intent, Finding) or of the approved
 * requirements graph in specs/requirements.schema.json. No new wire payload is invented;
 * fields that analysis does not read are simply omitted from the local view.
 *
 * Execution evidence, candidate identity and approved-profile identity are NOT redefined
 * here. They come from `@cocurrent/contracts`, which is the authority for them: the local
 * `CheckExecutionEvidence` type is gone, and with it the local `candidateId` field that
 * conflated "which candidate was verified" with "which execution attempt reported".
 */
import type {
  CandidateStatus,
  CheckOutcome,
  CheckProfile,
  ExecutionEvidence,
  RunnerJob,
  RunnerJobParticipant,
} from '@cocurrent/contracts';

export type { CandidateStatus, CheckOutcome, CheckProfile, ExecutionEvidence, RunnerJob, RunnerJobParticipant };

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

/**
 * Observed coordination state for one classification call.
 *
 * `job` and `approvedProfile` replace the previous `activeCheckProfileDigest` and
 * `activeRunnerImageDigest` strings. A digest string could only be compared to another
 * string; the resolved job carries the whole candidate identity, including the
 * session-to-snapshot association and its required order, and the profile carries the
 * approved check-to-acceptance mapping whose digest is RECOMPUTED from its content rather
 * than trusted as a label.
 *
 * Both are nullable, and null is a GAP, never a permission: evidence that cannot be
 * bound to a resolved job and an approved profile is ignored with a stated reason. The
 * server resolves both from its own storage; analysis never derives them from a payload.
 */
export type CandidateInputs = {
  projectId: string;
  epochId: string;
  /** The server-resolved current job, or null when the server could not resolve one. */
  job: RunnerJob | null;
  /** The approved check profile from server approval storage, or null when unresolved. */
  approvedProfile: CheckProfile | null;
  scopes: DeclaredScope[];
  snapshots: SnapshotSummary[];
  evidence: ExecutionEvidence[];
};

/** protocol.schema.json#/$defs/Finding, reproduced exactly. No field is added. */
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
  | 'IDENTITY_UNRESOLVED'
  | 'EPOCH_MISMATCH'
  | 'SPEC_REVISION_MISMATCH'
  | 'PROFILE_DIGEST_MISMATCH'
  | 'RUNNER_IMAGE_MISMATCH'
  | 'CANDIDATE_MISMATCH'
  | 'SNAPSHOT_SET_MISMATCH'
  | 'SNAPSHOT_ORDER_MISMATCH'
  | 'PARTICIPANT_SNAPSHOT_MISMATCH';

/**
 * Evidence that exists but cannot describe the current source; kept visible, never
 * applied. Identified by the candidate it claims plus the attempt that reported it, so
 * two attempts of one candidate are two rows rather than one.
 */
export type IgnoredEvidence = {
  candidateDigest: string;
  attemptId: string;
  reason: IgnoredEvidenceReason;
  detail: string;
};

/** Evidence whose identity is current but which cannot act as an authoritative result. */
export type RejectedEvidence = {
  candidateDigest: string;
  attemptId: string;
  code: 'INCONSISTENT_EVIDENCE' | 'NON_FINAL_STATUS' | 'COVERAGE_LIMITED';
  detail: string;
};

export type AnalysisResult = {
  specRevision: number;
  findings: Finding[];
  /**
   * Check ids proven by a self-consistent, completed candidate that matches the current
   * source and excluded no expected participant. Nothing else may enter this list.
   *
   * This is a REPORTING field. It no longer authorizes clearing an execution failure:
   * that requires a per-persisted-failure clearance record (see `reconcileFindings`).
   */
  verifiedCheckIds: string[];
  /**
   * Acceptance criteria covered AUTHORITATIVELY, from the approved profile mapping of a
   * current, complete candidate. Empty for a coverage-limited or non-authoritative record.
   */
  coveredAcceptanceIds: string[];
  /**
   * Acceptance criteria whose approved check passed with exit 0, REGARDLESS of authority.
   *
   * Observations, not verification. For an `incomplete`, superseded or participant-
   * excluding record these are real but non-authoritative and must never be presented as
   * coverage; they are kept distinct from `coveredAcceptanceIds` for exactly that reason.
   */
  observedPassedAcceptanceIds: string[];
  unmappedPaths: string[];
  /** Evidence whose candidate identity does not describe the current source. */
  ignoredEvidence: IgnoredEvidence[];
  /** Current evidence that is contradictory, not final, or covers only a subset. */
  rejectedEvidence: RejectedEvidence[];
  /** Parts of candidate identity this call could not check locally. */
  identityGaps: string[];
  notProven: string[];
};
