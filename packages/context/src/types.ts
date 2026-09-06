/**
 * Shared shapes for the deterministic requirements-graph core.
 *
 * These types mirror specs/requirements.schema.json (v0.2.0) and
 * specs/relations.json. They are hand written for CTX-01 because the generated
 * shared types are an FND-01 deliverable owned by Aditya; see the contract
 * request in coordination/reports/aayush/.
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

export interface ContractBoundary {
  contractId: string;
  providerComponentIds: string[];
  providerTaskIds: string[];
  consumerComponentIds: string[];
  consumerTaskIds: string[];
}

export interface BlockedReason {
  code: string;
  message: string;
  ids: string[];
}

export interface ContextBundle {
  revision: number;
  renderingVersion: string;
  /** The mandatory closure. Never reduced by a budget and never truncated. */
  mandatoryIds: string[];
  /**
   * Exactly the records rendered here: mandatory, the optional records that
   * fit, and the governing rules rendered with them. Disjoint from deferredIds.
   */
  includedIds: string[];
  /**
   * Optional records judged relevant that did not fit, including records
   * deferred because their governing rules would not fit with them. Unrelated
   * records are never listed. A deferred record is a hint, not a task seed, a
   * prerequisite or authorization to edit; no retrieval operation exists yet.
   */
  deferredIds: string[];
  prerequisiteTaskIds: string[];
  contractBoundaries: ContractBoundary[];
  renderedContext: string;
  renderedBytes: number;
  budgetBytes: number;
  bundleHash: string;
  /**
   * True when this bundle cannot be delivered as mandatory context. False means
   * only that context selection succeeded — it is NOT canStart. Authoritative
   * approval, current-revision checks, prerequisite completion, scope leases
   * and canStart are separate server responsibilities.
   */
  blocked: boolean;
  blockedReasons: BlockedReason[];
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
  ): ValidationResult;
  buildContext(
    approvedGraph: RequirementsGraph,
    intent: Intent,
    limits?: ContextLimits,
  ): ContextBundle;
  computeImpact(previous: RequirementsGraph, next: RequirementsGraph): ImpactResult;
}
