/**
 * The public approved-context entry point.
 *
 * `buildContext` is the only function that produces a bundle carrying an
 * authoritative revision. It binds the graph it renders to a server-resolved
 * ApprovedSpecRef before any graph text exists, so unapproved or mismatched
 * content cannot reach an agent through this path.
 *
 * A well-formed ApprovedSpecRef is a fact the server resolved from approved
 * storage. It is NOT proof that a human approved anything merely because its
 * fields validate, and `blocked === false` is still not `canStart`: approval,
 * revision currency, prerequisite completion and scope leases stay server
 * responsibilities.
 */
import { approvedRefProblems, graphContentHash, GraphContentError } from '@cocurrent/contracts';
import type { BoundaryProblem } from '@cocurrent/contracts';

import { canonicalJson } from './canonical.js';
import { DEFAULT_BUDGET_BYTES, RENDERING_VERSION, selectContext } from './select.js';
import type {
  ApprovedSpecRef,
  BlockedReason,
  ContextBundle,
  ContextLimits,
  Intent,
  RequirementsGraph,
} from './types.js';
import { createHash } from 'node:crypto';

/**
 * A caller-supplied input the boundary refuses outright.
 *
 * A malformed reference is NOT turned into a blocked bundle: doing that would
 * require inventing a revision to satisfy the bundle shape, and revision 0 or
 * the proposal's baseRevision are exactly the wrong answers. The server maps
 * this to INVALID_INPUT.
 */
export class ContextInputError extends Error {
  readonly code: 'INVALID_APPROVED_REF' | 'INVALID_GRAPH';
  readonly problems: readonly BoundaryProblem[];

  constructor(code: ContextInputError['code'], problems: readonly BoundaryProblem[]) {
    super(`${code}: ${problems.map((problem) => problem.code).join(', ') || 'no detail'}`);
    this.name = 'ContextInputError';
    this.code = code;
    this.problems = problems;
  }
}

/**
 * Guard for a gap in the shared checker, reported to Aditya rather than patched
 * in his package: `approvedRefProblems` tests `Number.isInteger(specRevision)`,
 * which accepts 1e21 — an integer that is not a safe integer, cannot round-trip
 * through the canonical encoder, and cannot be a real server-assigned revision.
 */
function unsafeRevisionProblems(approved: ApprovedSpecRef): BoundaryProblem[] {
  return Number.isSafeInteger(approved.specRevision)
    ? []
    : [
        {
          code: 'UNSAFE_SPEC_REVISION',
          detail: `specRevision ${String(approved.specRevision)} is not a safe integer; a server-assigned revision must survive canonical encoding`,
        },
      ];
}

/** A refusal bundle carries no graph text at all, only why it was refused. */
function refusedBundle(
  approved: ApprovedSpecRef,
  budgetBytes: number,
  blockedReasons: BlockedReason[],
): ContextBundle {
  const bundleHash = createHash('sha256')
    .update(
      canonicalJson({
        renderingVersion: RENDERING_VERSION,
        projectId: approved.projectId,
        revision: approved.specRevision,
        graphHash: approved.graphHash,
        refused: blockedReasons.map((reason) => ({
          code: reason.code,
          message: reason.message,
          ids: [...reason.ids],
        })),
      }),
    )
    .digest('hex');
  return {
    revision: approved.specRevision,
    renderingVersion: RENDERING_VERSION,
    mandatoryIds: [],
    includedIds: [],
    deferredIds: [],
    prerequisiteTaskIds: [],
    contractBoundaries: [],
    renderedContext: '',
    renderedBytes: 0,
    budgetBytes,
    bundleHash,
    blocked: true,
    blockedReasons,
  };
}

/**
 * Build approved context for an explicit intent.
 *
 * @param approvedGraph The graph the server read for `approved.specRevision`.
 * @param approved Server-resolved approved reference. Validated, never trusted
 *   as evidence of human approval.
 * @throws ContextInputError when the reference or the graph is unusable. A
 *   refused input never becomes a bundle with an invented revision.
 */
export function buildContext(
  approvedGraph: RequirementsGraph,
  approved: ApprovedSpecRef,
  intent: Intent,
  limits: ContextLimits = {},
): ContextBundle {
  const refProblems = [...approvedRefProblems(approved), ...(
    // Only meaningful once the shared checker confirmed the shape.
    approvedRefProblems(approved).length === 0 ? unsafeRevisionProblems(approved) : []
  )];
  if (refProblems.length > 0) throw new ContextInputError('INVALID_APPROVED_REF', refProblems);

  const budgetBytes = limits.budgetBytes ?? DEFAULT_BUDGET_BYTES;

  // The graph is bound to the reference BEFORE any text is rendered.
  if (approvedGraph.projectId !== approved.projectId) {
    return refusedBundle(approved, budgetBytes, [
      {
        code: 'PROJECT_MISMATCH',
        message: `the graph declares project ${approvedGraph.projectId} but the approved reference names ${approved.projectId}; no context was rendered`,
        ids: [],
      },
    ]);
  }

  let actualHash: string;
  try {
    actualHash = graphContentHash(approvedGraph);
  } catch (error) {
    if (error instanceof GraphContentError) {
      throw new ContextInputError('INVALID_GRAPH', error.problems);
    }
    throw error;
  }
  if (actualHash !== approved.graphHash) {
    return refusedBundle(approved, budgetBytes, [
      {
        code: 'GRAPH_HASH_MISMATCH',
        message: `the graph hashes to ${actualHash} but the approved reference names ${approved.graphHash}; no context was rendered`,
        ids: [],
      },
    ]);
  }

  const selection = selectContext(approvedGraph, intent, limits, approved.specRevision);
  return { ...selection, revision: approved.specRevision };
}
