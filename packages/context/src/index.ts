/**
 * packages/context public surface (CTX-01, first milestone).
 *
 * Pure deterministic graph validation, approved context selection and bounded
 * optional context (ranking policy: packages/context/README.md). `buildContext`
 * binds an approved reference; `selectContext` is the same private selection
 * without one, for preview and impact analysis of unapproved proposals. The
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
export { canonicalJson } from './canonical.js';
export { ACYCLIC_RELATIONS, NODE_KINDS, RELATION_RULES, RELATION_TYPES, SCHEMA_VERSION } from './relations.js';
export { parseProposal } from './shape.js';
export type { ShapeResult } from './shape.js';
export { buildContext, ContextInputError } from './approved.js';
export { DEMO_TASK_IDS, MAX_REFUSAL_BYTES, resolveDemoContext } from './demo.js';
export type { DemoResolution, DemoRefusalCode, DemoTaskId, ResolveDemoContextInput } from './demo.js';
export { DEFAULT_BUDGET_BYTES, RENDERING_VERSION, selectContext } from './select.js';
export { MAX_CANDIDATE_DISTANCE, pathsRelated, rankOptionalCandidates } from './optional.js';
export type { OptionalCandidate } from './optional.js';
export { computeImpact, diffGraphs, ImpactInputError } from './impact.js';
export type { EdgeKey, GraphDiff } from './impact.js';
export { isSafePath, validateProposal } from './validate.js';
export type * from './types.js';

import { computeImpact } from './impact.js';
import { buildContext } from './approved.js';
import { validateProposal } from './validate.js';
import type { ContextService } from './types.js';

/** The ContextService boundary. Still local; adoption of the shared name is Aditya's. */
export const contextService: ContextService = {
  validateProposal,
  buildContext,
  computeImpact,
};
