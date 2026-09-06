/**
 * Endpoint rules mirroring specs/relations.json v0.2.0.
 *
 * The JSON file stays authoritative and read-only (Aditya owns specs/).
 * packages/context must stay free of filesystem I/O, so the table is embedded
 * and test/context.test.ts asserts it still equals the parsed spec file.
 */
import type { NodeKind, RelationType } from './types.js';

export const SCHEMA_VERSION = '0.2.0';

export const RELATION_RULES: Record<RelationType, { from: NodeKind[]; to: NodeKind[] }> = {
  implements: { from: ['task'], to: ['requirement'] },
  affects: { from: ['task', 'requirement'], to: ['component'] },
  depends_on: { from: ['task'], to: ['task'] },
  provides: { from: ['component'], to: ['contract'] },
  consumes: { from: ['component'], to: ['contract'] },
  governed_by: {
    from: ['task', 'requirement', 'component', 'contract'],
    to: ['constraint', 'decision'],
  },
  accepted_by: { from: ['requirement'], to: ['acceptance'] },
  verified_by: { from: ['acceptance'], to: ['check'] },
};

/** Only these relations must stay acyclic; other relations may form cycles. */
export const ACYCLIC_RELATIONS: RelationType[] = ['depends_on'];

export const NODE_KINDS: NodeKind[] = [
  'requirement',
  'constraint',
  'component',
  'contract',
  'task',
  'acceptance',
  'check',
  'decision',
];

export const RELATION_TYPES = Object.keys(RELATION_RULES) as RelationType[];
