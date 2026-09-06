/**
 * packages/context public surface (CTX-01, first milestone).
 *
 * Pure deterministic graph validation, mandatory context selection and bounded
 * optional context (ranking policy: packages/context/README.md). The
 * exported object is the proposed narrow boundary for apps/server and
 * packages/adapters; see docs/CONTRACTS.md "Internal module contracts to
 * freeze" and the contract request in coordination/reports/aayush/.
 *
 * computeImpact is implemented here as an isolated revision-impact checkpoint
 * (README, "Revision impact"). It reports potential impact for review; it does
 * not approve a proposal, and validateProposal still refuses to validate an
 * update against a previous revision until the remaining retirement and
 * provenance checks land.
 */
export { canonicalJson } from './canonical.ts';
export { ACYCLIC_RELATIONS, NODE_KINDS, RELATION_RULES, RELATION_TYPES, SCHEMA_VERSION } from './relations.ts';
export { parseProposal } from './shape.ts';
export type { ShapeResult } from './shape.ts';
export { buildContext, DEFAULT_BUDGET_BYTES, RENDERING_VERSION } from './select.ts';
export { MAX_CANDIDATE_DISTANCE, pathsRelated, rankOptionalCandidates } from './optional.ts';
export type { OptionalCandidate } from './optional.ts';
export { computeImpact, diffGraphs, ImpactInputError } from './impact.ts';
export type { EdgeKey, GraphDiff } from './impact.ts';
export { isSafePath, validateProposal } from './validate.ts';
export type * from './types.ts';

import { computeImpact } from './impact.ts';
import { buildContext } from './select.ts';
import { validateProposal } from './validate.ts';
import type { ContextService } from './types.ts';

/** The proposed ContextService boundary, still local and provisional. */
export const contextService: ContextService = {
  validateProposal,
  buildContext,
  computeImpact,
};
