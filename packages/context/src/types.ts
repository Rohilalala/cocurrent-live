import type {
  ApprovedSpecRef,
  ContractBoundarySummary,
  DomainBlockedReason,
  DomainContextBundle,
} from '@cocurrent/contracts';

export type { ApprovedSpecRef, ContractBoundarySummary, DomainBlockedReason, DomainContextBundle };

/**
 * Shared shapes for the deterministic requirements-graph core.
 *
 * The bundle, boundary and blocked-reason shapes are now the shared ones from
 * @cocurrent/contracts. The graph shapes below stay local on purpose: the
 * shared `RequirementsGraph` types `kind`, `priority` and `verification` as
 * plain `string`, which cannot express the unions this package's relation and
 * kind checks rely on. The shared graph helpers accept `unknown` and validate,
 * so nothing is lost by keeping the stricter local shapes; discarding them to
 * satisfy the compiler would remove real checks.
 *
 * Nothing here may import HTTP, database, filesystem or native-model modules.
 */

export type NodeKind =
  | 'requirement'
  | 'constraint'
  | 'component'
  | 'contract'
  | 'task'
  | 'acceptance'
  | 'check'
  | 'decision';

export type RelationType =
  | 'implements'
  | 'affects'
  | 'depends_on'
  | 'provides'
  | 'consumes'
  | 'governed_by'
  | 'accepted_by'
  | 'verified_by';

export type Priority = 'must' | 'should' | 'could';
export type Verification = 'automated' | 'manual' | 'not_applicable';

export interface NodeDetails {
  contractText: string;
  checkProfileId: string;
  acceptanceText: string;
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  title: string;
  description: string;
  sourceRefs: string[];
  paths: string[];
  tags: string[];
  priority: Priority;
  verification: Verification;
  details: NodeDetails;
}

export interface GraphEdge {
  from: string;
  type: RelationType;
  to: string;
  rationale: string;
  sourceRefs: string[];
}

export interface SourceRecord {
  id: string;
  path: string;
  sha256: string;
}

export interface OpenQuestion {
  id: string;
  question: string;
  blocking: boolean;
  affectedIds: string[];
}

export interface Assumption {
  id: string;
  text: string;
  affectedIds: string[];
  requiresLeadReview: true;
}

export interface RequirementsGraph {
  schemaVersion: '0.2.0';
  projectId: string;
  baseRevision: number;
  sources: SourceRecord[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  retiredIds: string[];
  openQuestions: OpenQuestion[];
  assumptions: Assumption[];
}

/**
 * Source facts supplied by the local prepare step, never by the converting
 * model. `anchors` is the exact set of document anchors found in the file.
 * When no manifest is supplied, source hashes and anchors stay unverified and
 * the result reports sourceVerification: 'skipped'.
 */
export interface SourceManifestEntry {
  id: string;
  path: string;
  sha256: string;
  anchors: string[];
}

export interface SourceManifest {
  entries: SourceManifestEntry[];
}

export type Severity = 'error' | 'warning';

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  /** Offending record IDs, sorted. Empty when the defect is document level. */
  ids: string[];
  /** JSON pointer into the proposal document. */
  path: string;
}

export interface ValidationResult {
  /**
   * Structural and graph correctness only. True when the only diagnostics left
   * are approval-readiness ones (blocking questions, an empty graph, or a
   * missing prepared source manifest).
   */
  valid: boolean;
  /**
   * No diagnostics at all, including provenance: the proposal is ready to be
   * put in front of the lead. False whenever source facts were not verified.
   * Approval itself remains a human act on the server, never this function.
   */
  approvable: boolean;
  diagnostics: Diagnostic[];
  /**
   * 'verified' only when a prepared source manifest was supplied and checked.
   * 'skipped' marks a preview run; it never means the sources were trusted.
   */
  sourceVerification: 'verified' | 'skipped';
}

/** Explicit declaration submitted by a native agent; never inferred text. */
export interface Intent {
  taskIds: string[];
  requirementIds?: string[];
  contractIds?: string[];
  plannedPaths?: string[];
  summary?: string;
}

export interface ContextLimits {
  /** Rendered UTF-8 bytes. Server budgets bytes; native token counts differ. */
  budgetBytes?: number;
}

/**
 * Adopted from @cocurrent/contracts. The local declarations these replace were
 * field-for-field identical, as the CTX-01-007 owner review recorded.
 */
export type ContractBoundary = ContractBoundarySummary;

export type BlockedReason = DomainBlockedReason;

/**
 * The approved-context result: the shared DomainContextBundle exactly.
 *
 * Its `revision` is the authoritative approved revision supplied through
 * ApprovedSpecRef, never a proposal's baseRevision.
 */
export type ContextBundle = DomainContextBundle;

/**
 * Result of the PRIVATE selection path. Identical to ContextBundle except that
 * `revision` is null for preview analysis of an unapproved proposal, so a
 * preview result cannot be handed out as an approved bundle by accident.
 */
export interface Selection extends Omit<DomainContextBundle, 'revision'> {
  revision: number | null;
}

export interface ImpactResult {
  /** Changed node IDs plus both endpoints of every changed edge, sorted. */
  changedIds: string[];
  /**
   * Tasks that may need refreshed context if this proposal were approved.
   * Potential impact for review only: not a failed test, not a task-order
   * dependency, and not a bar on starting other work.
   */
  affectedTaskIds: string[];
  /** Affected components, plus the components affected tasks declare. */
  affectedComponentIds: string[];
}

/**
 * Proposed narrow boundary for apps/server and packages/adapters. PROVISIONAL:
 * these shapes stay local to packages/context until Aditya and the coordinator
 * reconcile them with the wire schemas in specs/.
 *
 * Preconditions the caller still owns:
 * - `RequirementsGraph.baseRevision` is the proposal's base, NOT the approved
 *   server revision; the server supplies revision identity.
 * - `validateProposal` never approves anything; only the designated lead does.
 * - `buildContext(...).blocked === false` means context selection succeeded, not
 *   that an agent may start coding. canStart, prerequisite completion, scope
 *   leases and staleness are server responsibilities.
 *
 * Names follow docs/CONTRACTS.md "Internal module contracts to freeze".
 * computeImpact is implemented as of the isolated revision-impact checkpoint;
 * it reports potential impact and approves nothing.
 */
export interface ContextService {
  validateProposal(
    proposal: unknown,
    previous: RequirementsGraph | null,
    sourceManifest: SourceManifest | null,
    previousRevision?: number | null,
  ): ValidationResult;
  buildContext(
    approvedGraph: RequirementsGraph,
    approved: ApprovedSpecRef,
    intent: Intent,
    limits?: ContextLimits,
  ): ContextBundle;
  computeImpact(previous: RequirementsGraph, next: RequirementsGraph): ImpactResult;
}
