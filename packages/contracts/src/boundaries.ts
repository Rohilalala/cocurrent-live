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
 * It deliberately does NOT carry `projectId`, `sessionId`, `intentRevision` or
 * `eventCursor`: those are server-resolved facts about an authenticated session,
 * not properties of a graph traversal. packages/context must not invent them.
 */
export interface DomainContextBundle {
  readonly revision: number;
  readonly renderingVersion: string;
  readonly mandatoryIds: readonly string[];
  readonly includedIds: readonly string[];
  readonly deferredIds: readonly string[];
  readonly renderedContext: string;
  readonly bundleHash: string;
  readonly blocked: boolean;
  readonly blockedReasons: readonly { code: string; message: string }[];
}

/** The session facts only the server can supply, after authenticating it. */
export interface ServerResolvedSession {
  readonly projectId: string;
  readonly sessionId: string;
  /** Server-assigned; the client's expected value is checked, never trusted. */
  readonly intentRevision: number;
  readonly eventCursor: number;
}

/**
 * Project a domain bundle onto protocol.schema.json#/$defs/ContextBundle.
 *
 * Assumes the caller already authenticated the device, resolved session
 * ownership and confirmed `approved.specRevision` is an approved revision.
 * The mapping is mechanical on purpose: it adds no relevance decision.
 */
export function toWireContextBundle(
  domain: DomainContextBundle,
  approved: ApprovedSpecRef,
  session: ServerResolvedSession,
): Record<string, unknown> {
  return {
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
    // stay in the domain object for findings and logs.
    reasons: domain.blockedReasons.map((r) => `${r.code}: ${r.message}`),
    renderedContext: domain.renderedContext,
    eventCursor: session.eventCursor,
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
 * whether another session holds an overlapping scope, or whether the intent it
 * declared is still current. Those are server facts, and every one of them can
 * be false while the traversal itself succeeded — which is exactly how an agent
 * would start editing against superseded context.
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
