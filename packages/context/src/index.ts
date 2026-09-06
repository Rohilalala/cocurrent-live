/**
 * packages/context public surface (CTX-01, first milestone).
 *
 * Pure deterministic graph validation and mandatory context selection. The
 * exported object is the proposed narrow boundary for apps/server and
 * packages/adapters; see docs/CONTRACTS.md "Internal module contracts to
 * freeze" and the contract request in coordination/reports/aayush/.
 *
 * computeImpact is declared on the ContextService interface but deliberately
 * NOT implemented here; it lands with CTX-02 revision-impact work.
 */
export { canonicalJson } from './canonical.ts';
export { ACYCLIC_RELATIONS, NODE_KINDS, RELATION_RULES, RELATION_TYPES, SCHEMA_VERSION } from './relations.ts';
export { parseProposal } from './shape.ts';
export type { ShapeResult } from './shape.ts';
export { buildContext, DEFAULT_BUDGET_BYTES, RENDERING_VERSION } from './select.ts';
export { isSafePath, validateProposal } from './validate.ts';
export type * from './types.ts';

import { buildContext } from './select.ts';
import { validateProposal } from './validate.ts';
import type { ContextService } from './types.ts';

/** Implemented subset of the proposed ContextService boundary. */
export const contextService: Pick<ContextService, 'validateProposal' | 'buildContext'> = {
  validateProposal,
  buildContext,
};
