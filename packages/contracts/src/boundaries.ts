/**
 * PROPOSED internal boundaries — provisional, pending coordinator and owner review.
 *
 * Nothing here is an approved wire object. These are the narrow internal contracts
 * docs/CONTRACTS.md lists under "Internal module contracts to freeze", expressed as
 * types plus PURE runtime checks so packages/context, packages/analysis, apps/runner
 * and packages/adapters can consume one definition instead of four local ones.
 *
 * Three separations are the point of this module, because conflating either pair
 * produces a confident wrong answer rather than a compile error:
 *
 *   1. An APPROVED specification revision is not a proposal's `baseRevision`.
 *   2. A context bundle that is merely not blocked is not `canStart`.
 *   3. A server-resolved job is not a participant-declared snapshot.
 *
 * (3) lives in ./runnerjob.ts. (1) and (2) are here.
 *
 * Every function is pure: no I/O, no clock, no database. Each states what it
 * assumes the server already authenticated or resolved, because none of these
 * helpers authenticate anything.
 */

/** Marks a definition that has not been through coordinator/owner review. */
export const PROVISIONAL = "provisional: pending coordinator and owner review" as const;

/* -------------------------------------------------------------------------- */
/* 1. Approved specification identity versus proposal identity                 */
/* -------------------------------------------------------------------------- */

/**
 * A revision the designated lead actually approved. `specRevision` is assigned by
 * the server on approval and is the only number that may be compared against a
 * session's `expectedSpecRevision`.
 *
 * Assumes the server has already: authenticated the caller, checked project
 * membership, and read this revision from the approved history — not from a
 * document a client supplied.
 */
export interface ApprovedSpecRef {
  readonly projectId: string;
  /** Server-assigned approved revision. Never a document's own field. */
  readonly specRevision: number;
  /** Canonical hash of the approved graph content at this revision. */
  readonly graphHash: string;
}

/**
 * A submitted, not-yet-approved proposal. `baseRevision` states which approved
 * revision the author started from; it is an ANCESTOR POINTER, not this
 * document's own revision, and it is client-supplied.
 *
 * Assumes the server has validated the proposal's schema and recorded its hash.
 */
export interface ProposalRef {
  readonly projectId: string;
  readonly proposalId: string;
  readonly proposalHash: string;
  /** The approved revision this proposal was authored against. */
  readonly baseRevision: number;
}

export interface BoundaryProblem {
  readonly code: string;
  readonly detail: string;
}

/**
 * Refuse to treat a proposal as an approved revision.
 *
 * A proposal carrying `baseRevision: 3` describes a change *to* revision 3; it is
 * not revision 3, and it is not revision 4 either. Passing one where an
 * `ApprovedSpecRef` is expected would let unapproved content reach a context
 * bundle, which product rule R11 forbids.
 */
export function approvedRefProblems(value: unknown): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  if (typeof value !== "object" || value === null) {
    return [
      { code: "NOT_AN_OBJECT", detail: "approved specification reference must be an object" },
    ];
  }
  const v = value as Record<string, unknown>;

  if (Object.hasOwn(v, "baseRevision") || Object.hasOwn(v, "proposalId")) {
    problems.push({
      code: "PROPOSAL_USED_AS_APPROVED",
      detail:
        "value carries proposal fields (baseRevision/proposalId); a proposal's baseRevision is an ancestor pointer, not an approved revision",
    });
  }
  if (typeof v.projectId !== "string" || v.projectId.length === 0) {
    problems.push({ code: "MISSING_PROJECT", detail: "projectId is required" });
  }
  if (!Number.isInteger(v.specRevision) || (v.specRevision as number) < 0) {
    problems.push({
      code: "MISSING_SPEC_REVISION",
      detail: "specRevision must be a server-assigned integer >= 0",
    });
  }
  if (typeof v.graphHash !== "string" || !/^[a-f0-9]{64}$/.test(v.graphHash)) {
    problems.push({ code: "BAD_GRAPH_HASH", detail: "graphHash must be lowercase sha-256 hex" });
  }
  return problems;
}

export function isApprovedSpecRef(value: unknown): value is ApprovedSpecRef {
  return approvedRefProblems(value).length === 0;
}

/* -------------------------------------------------------------------------- */
/* 2. Domain context bundle versus the approved wire ContextBundle             */
/* -------------------------------------------------------------------------- */

/**
 * What a pure context engine can compute from an approved graph and an intent.
 *
 * Reconciled against Aayush's accepted CTX bundle (6c4e17d). `prerequisiteTaskIds`,
 * `contractBoundaries`, `renderedBytes`, `budgetBytes` and the structured
 * `blockedReasons` with IDs are genuine DOMAIN RESULTS of the traversal, so they
 * are kept here even though the wire ContextBundle has no field for them. The
 * server needs them: prerequisites feed canStart, contract boundaries and byte
 * accounting feed findings and budget diagnostics, and reason IDs say which
 * records caused a block.
 *
 * It deliberately does NOT carry `projectId`, `sessionId`, `intentRevision` or
 * `eventCursor`: those are server-resolved facts about an authenticated session,
 * not properties of a graph traversal. packages/context must not invent them.
 */
export interface ContractBoundarySummary {
  readonly contractId: string;
  readonly providerComponentIds: readonly string[];
  readonly providerTaskIds: readonly string[];
  readonly consumerComponentIds: readonly string[];
  readonly consumerTaskIds: readonly string[];
}

export interface DomainBlockedReason {
  readonly code: string;
  readonly message: string;
  /** Records that caused the block. Empty when the reason is not record-specific. */
  readonly ids: readonly string[];
}

export interface DomainContextBundle {
  /** The approved revision the traversal ran over. Compared, never overwritten. */
  readonly revision: number;
  readonly renderingVersion: string;
  readonly mandatoryIds: readonly string[];
  readonly includedIds: readonly string[];
  readonly deferredIds: readonly string[];
  /** Tasks that must be complete before this one starts. Feeds canStart. */
  readonly prerequisiteTaskIds: readonly string[];
  readonly contractBoundaries: readonly ContractBoundarySummary[];
  readonly renderedContext: string;
  readonly renderedBytes: number;
  readonly budgetBytes: number;
  readonly bundleHash: string;
  readonly blocked: boolean;
  readonly blockedReasons: readonly DomainBlockedReason[];
}

/** The session facts only the server can supply, after authenticating it. */
export interface ServerResolvedSession {
  readonly projectId: string;
  readonly sessionId: string;
  /** Server-assigned; the client's expected value is checked, never trusted. */
  readonly intentRevision: number;
  readonly eventCursor: number;
}

export type WireProjection =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | { readonly ok: true; readonly bundle: Record<string, unknown> };

/**
 * Project a domain bundle onto protocol.schema.json#/$defs/ContextBundle.
 *
 * REFUSES rather than relabels. Stamping the current `specRevision` onto a
 * bundle built from an older revision would emit a current-looking object whose
 * text and hash are stale — the precise shape of an agent editing against
 * superseded context while everything reports healthy. Likewise a session in
 * one project must not receive a bundle approved in another.
 *
 * A server revision-equivalence refresh (docs/CONTEXT-ENGINE.md) is a separate,
 * approved operation that requires actual equivalence evidence. This mapper has
 * none, so it cannot perform one.
 *
 * Assumes the caller already authenticated the device, resolved session
 * ownership and confirmed `approved.specRevision` is an approved revision.
 */
export function toWireContextBundle(
  domain: DomainContextBundle,
  approved: ApprovedSpecRef,
  session: ServerResolvedSession,
): WireProjection {
  const problems: BoundaryProblem[] = [];

  if (domain.revision !== approved.specRevision) {
    problems.push({
      code: "BUNDLE_REVISION_MISMATCH",
      detail: `bundle was built from revision ${String(domain.revision)} but the approved revision is ${String(approved.specRevision)}; rebuild it rather than relabelling stale content`,
    });
  }
  if (approved.projectId !== session.projectId) {
    problems.push({
      code: "PROJECT_MISMATCH",
      detail: "the approved specification and the session belong to different projects",
    });
  }
  if (!/^[a-f0-9]{64}$/.test(domain.bundleHash)) {
    problems.push({ code: "BAD_BUNDLE_HASH", detail: "bundleHash must be lowercase sha-256 hex" });
  }
  if (!Number.isSafeInteger(session.intentRevision) || session.intentRevision < 0) {
    problems.push({
      code: "BAD_INTENT_REVISION",
      detail: "intentRevision must be an integer >= 0",
    });
  }
  if (!Number.isSafeInteger(session.eventCursor) || session.eventCursor < 0) {
    problems.push({ code: "BAD_EVENT_CURSOR", detail: "eventCursor must be an integer >= 0" });
  }

  // Structural invariants enforced HERE, at the declared validation boundary,
  // because a typed object alone establishes nothing about completeness.
  const included = new Set(domain.includedIds);
  const missingMandatory = domain.mandatoryIds.filter((id) => !included.has(id));
  if (!domain.blocked && missingMandatory.length > 0) {
    problems.push({
      code: "MANDATORY_NOT_INCLUDED",
      detail: `mandatory records absent from includedIds: ${missingMandatory.join(", ")}`,
    });
  }
  const bothIncludedAndDeferred = domain.deferredIds.filter((id) => included.has(id));
  if (bothIncludedAndDeferred.length > 0) {
    problems.push({
      code: "DEFERRED_OVERLAPS_INCLUDED",
      detail: `records are both included and deferred: ${bothIncludedAndDeferred.join(", ")}`,
    });
  }
  if (!domain.blocked && domain.blockedReasons.length > 0) {
    problems.push({
      code: "UNBLOCKED_WITH_REASONS",
      detail: "bundle reports blocked=false while carrying blocked reasons",
    });
  }
  if (domain.blocked && domain.blockedReasons.length === 0) {
    problems.push({
      code: "BLOCKED_WITHOUT_REASON",
      detail: "a blocked bundle must say why",
    });
  }

  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    bundle: {
      projectId: session.projectId,
      sessionId: session.sessionId,
      specRevision: approved.specRevision,
      intentRevision: session.intentRevision,
      bundleHash: domain.bundleHash,
      mandatoryIds: [...domain.mandatoryIds],
      includedIds: [...domain.includedIds],
      deferredIds: [...domain.deferredIds],
      blocked: domain.blocked,
      // The wire object carries reasons as bounded strings; the structured codes
      // and IDs stay in the domain object for findings and logs.
      reasons: domain.blockedReasons.map((r) =>
        r.ids.length > 0
          ? `${r.code}: ${r.message} (${r.ids.join(", ")})`
          : `${r.code}: ${r.message}`,
      ),
      renderedContext: domain.renderedContext,
      eventCursor: session.eventCursor,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 3. canStart is a server decision, not a bundle property                     */
/* -------------------------------------------------------------------------- */

export interface CanStartInputs {
  /** Output of a pure context build over an APPROVED revision. */
  readonly bundle: DomainContextBundle;
  /** The approved revision the bundle was actually built from. */
  readonly approved: ApprovedSpecRef;
  /** What the caller claimed it resolved against, from the validated Intent. */
  readonly expectedSpecRevision: number;
  readonly expectedIntentRevision: number;
  /** Server-assigned current intent revision for this session. */
  readonly currentIntentRevision: number;
  /**
   * Prerequisite tasks the server has confirmed complete. The bundle lists
   * `prerequisiteTaskIds`; only the server knows which are actually done, so
   * this fact must be supplied rather than inferred from the traversal.
   */
  readonly satisfiedPrerequisiteTaskIds: readonly string[];
  /**
   * Task IDs the native agent's resolution left ambiguous. Non-empty means the
   * human must choose; AMBIGUOUS_INTENT is never auto-resolved (R01).
   */
  readonly ambiguousTaskIds: readonly string[];
  /**
   * Whether the server granted this session a scope lease covering its declared
   * paths. `no_lease` is not the same as an overlap: it means eligibility was
   * never established.
   */
  readonly scopeEligibility: "granted" | "no_lease" | "conflict";
  /** Unresolved scope overlaps. Any blocking entry prevents starting. */
  readonly scopeConflicts: readonly { readonly severity: "info" | "warning" | "blocking" }[];
  /**
   * Whether an approved, executable check profile exists. Absent means context
   * can still be served, but verification state is setup_required (R13); it does
   * NOT by itself prevent coding from starting.
   */
  readonly verificationSetupComplete: boolean;
}

export interface CanStartDecision {
  readonly canStart: boolean;
  /** Every failing condition, not just the first, so a human sees the whole picture. */
  readonly reasons: readonly BoundaryProblem[];
  /** Mirrors R13: context may be usable while verification is not yet configured. */
  readonly verificationState: "ready" | "setup_required";
}

/**
 * Decide whether a session may begin coding.
 *
 * `bundle.blocked === false` is NECESSARY BUT NOT SUFFICIENT. A pure graph
 * traversal cannot know whether the caller resolved against a stale revision,
 * whether its prerequisites are complete, whether its intent was ambiguous,
 * whether a scope lease was granted, or whether the declared intent is still
 * current. Every one of those can be false while the traversal itself
 * succeeded — which is exactly how an agent starts editing against superseded
 * or contested context.
 *
 * Assumes the caller is authenticated and a member of the project; this function
 * performs no authorization and must never be the only gate.
 */
export function decideCanStart(inputs: CanStartInputs): CanStartDecision {
  const reasons: BoundaryProblem[] = [];

  if (inputs.bundle.blocked) {
    reasons.push({
      code: "CONTEXT_BLOCKED",
      detail:
        inputs.bundle.blockedReasons.map((r) => r.code).join(", ") || "context bundle is blocked",
    });
  }
  if (inputs.bundle.mandatoryIds.length === 0) {
    reasons.push({
      code: "NO_MANDATORY_CONTEXT",
      detail: "an unblocked bundle with no mandatory records is not a resolved task",
    });
  }
  if (inputs.expectedSpecRevision !== inputs.approved.specRevision) {
    reasons.push({
      code: "STALE_CONTEXT",
      detail: `caller resolved against spec revision ${String(inputs.expectedSpecRevision)}, approved is ${String(inputs.approved.specRevision)}`,
    });
  }
  if (inputs.bundle.revision !== inputs.approved.specRevision) {
    reasons.push({
      code: "BUNDLE_REVISION_MISMATCH",
      detail: `bundle was built from revision ${String(inputs.bundle.revision)} but the approved revision is ${String(inputs.approved.specRevision)}`,
    });
  }
  if (inputs.expectedIntentRevision !== inputs.currentIntentRevision) {
    reasons.push({
      code: "REVISION_CONFLICT",
      detail: `caller expected intent revision ${String(inputs.expectedIntentRevision)}, current is ${String(inputs.currentIntentRevision)}`,
    });
  }
  if (inputs.ambiguousTaskIds.length > 0) {
    reasons.push({
      code: "AMBIGUOUS_INTENT",
      detail: `intent did not resolve to a single task: ${[...inputs.ambiguousTaskIds].join(", ")}`,
    });
  }
  const satisfied = new Set(inputs.satisfiedPrerequisiteTaskIds);
  const outstanding = inputs.bundle.prerequisiteTaskIds.filter((id) => !satisfied.has(id));
  if (outstanding.length > 0) {
    reasons.push({
      code: "PREREQUISITES_INCOMPLETE",
      detail: `prerequisite tasks are not complete: ${outstanding.join(", ")}`,
    });
  }
  if (inputs.scopeEligibility !== "granted") {
    reasons.push({
      code: inputs.scopeEligibility === "conflict" ? "SCOPE_CONFLICT" : "SCOPE_NOT_LEASED",
      detail: `scope eligibility is ${inputs.scopeEligibility}`,
    });
  }
  const blockingConflicts = inputs.scopeConflicts.filter((c) => c.severity === "blocking").length;
  if (blockingConflicts > 0) {
    reasons.push({
      code: "SCOPE_CONFLICT",
      detail: `${String(blockingConflicts)} unresolved blocking scope conflict(s)`,
    });
  }

  return {
    canStart: reasons.length === 0,
    reasons,
    // R13: a new project may load context before any check profile exists.
    verificationState: inputs.verificationSetupComplete ? "ready" : "setup_required",
  };
}
