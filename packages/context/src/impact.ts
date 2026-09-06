/**
 * Pure graph diff and revision impact.
 *
 * Answers one question for a lead reviewing a proposed change: which existing
 * tasks and components may need refreshed context if this proposal were
 * approved? The policy — comparison fields, set-like normalization, edge
 * identity, traversal direction and the conservative fallbacks — is documented
 * in packages/context/README.md, "Revision impact: diff and computeImpact".
 *
 * This computes potential impact only. It approves nothing, marks no session
 * stale and makes no proposal active; revision compare-and-swap and the active
 * approved revision are authoritative server inputs. Pure: no HTTP, database,
 * filesystem or native-model imports, and both inputs are read only.
 */
import { canonicalJson } from './canonical.ts';
import type { CanonicalValue } from './canonical.ts';
import { parseProposal } from './shape.ts';
import type { GraphEdge, GraphNode, ImpactResult, RequirementsGraph } from './types.ts';

/** Identity of an edge: the (from, type, to) triple. */
export interface EdgeKey {
  from: string;
  type: GraphEdge['type'];
  to: string;
}

/** Local, provisional diff shape. Not a wire operation. */
export interface GraphDiff {
  addedNodeIds: string[];
  removedNodeIds: string[];
  modifiedNodeIds: string[];
  addedEdges: EdgeKey[];
  removedEdges: EdgeKey[];
  modifiedEdges: EdgeKey[];
  /** Graph-wide fields that changed: sources, retiredIds, openQuestions, assumptions. */
  changedMetadata: string[];
  /** True when the change cannot be narrowed from these inputs (see README). */
  conservative: boolean;
  conservativeReasons: string[];
}

/** Rejected input. A malformed or cross-project pair never returns empty impact. */
export class ImpactInputError extends Error {
  readonly code: 'INVALID_INPUT' | 'PROJECT_MISMATCH';

  constructor(code: 'INVALID_INPUT' | 'PROJECT_MISMATCH', message: string) {
    super(message);
    this.name = 'ImpactInputError';
    this.code = code;
  }
}

/** Graph-wide fields whose change is meaningful but not expressible as edges. */
const METADATA_FIELDS = ['sources', 'retiredIds', 'openQuestions', 'assumptions'] as const;

function edgeKeyString(edge: EdgeKey): string {
  return `${edge.from} ${edge.type} ${edge.to}`;
}

function sortEdges(edges: EdgeKey[]): EdgeKey[] {
  return [...edges].sort((a, b) => {
    const left = edgeKeyString(a);
    const right = edgeKeyString(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** First occurrence wins; a repeated ID is a DUPLICATE_ID defect, not a diff decision. */
function nodesById(graph: RequirementsGraph): Map<string, GraphNode> {
  const nodes = new Map<string, GraphNode>();
  for (const node of graph.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  return nodes;
}

function edgesByKey(graph: RequirementsGraph): Map<string, GraphEdge> {
  const edges = new Map<string, GraphEdge>();
  for (const edge of graph.edges) {
    const key = edgeKeyString(edge);
    if (!edges.has(key)) edges.set(key, edge);
  }
  return edges;
}

/**
 * Comparable form of a node.
 *
 * `paths`, `tags` and `sourceRefs` are uniqueItems arrays in the schema, so
 * they compare as sets. Every other field, prose included, compares verbatim.
 */
function comparableNode(node: GraphNode): CanonicalValue {
  return {
    kind: node.kind,
    title: node.title,
    description: node.description,
    priority: node.priority,
    verification: node.verification,
    paths: [...new Set(node.paths)].sort(),
    tags: [...new Set(node.tags)].sort(),
    sourceRefs: [...new Set(node.sourceRefs)].sort(),
    details: {
      contractText: node.details.contractText,
      checkProfileId: node.details.checkProfileId,
      acceptanceText: node.details.acceptanceText,
    },
  };
}

/** Comparable form of an edge's non-identity fields. */
function comparableEdge(edge: GraphEdge): CanonicalValue {
  return {
    rationale: edge.rationale,
    sourceRefs: [...new Set(edge.sourceRefs)].sort(),
  };
}

function isGlobalConstraint(node: GraphNode | undefined): boolean {
  return node?.kind === 'constraint' && node.tags.includes('global');
}

function assertUsableInputs(previous: RequirementsGraph, next: RequirementsGraph): void {
  for (const [label, graph] of [
    ['previous', previous],
    ['next', next],
  ] as const) {
    const shape = parseProposal(graph);
    if (!shape.graph) {
      const codes = [...new Set(shape.diagnostics.map((diagnostic) => diagnostic.code))].sort();
      throw new ImpactInputError(
        'INVALID_INPUT',
        `The ${label} graph does not satisfy the v0.2.0 document shape (${codes.join(', ')}); impact cannot be computed.`,
      );
    }
  }
  if (previous.projectId !== next.projectId) {
    throw new ImpactInputError(
      'PROJECT_MISMATCH',
      `Impact compares revisions of one project; received ${previous.projectId} and ${next.projectId}.`,
    );
  }
}

/**
 * Compare two proposal graphs.
 *
 * Local and provisional: this reports what differs, never whether a removal is
 * an authorized retirement or whether the change may be approved.
 */
export function diffGraphs(previous: RequirementsGraph, next: RequirementsGraph): GraphDiff {
  assertUsableInputs(previous, next);

  const previousNodes = nodesById(previous);
  const nextNodes = nodesById(next);
  const addedNodeIds: string[] = [];
  const removedNodeIds: string[] = [];
  const modifiedNodeIds: string[] = [];
  for (const [id, node] of nextNodes) {
    const before = previousNodes.get(id);
    if (!before) {
      addedNodeIds.push(id);
      continue;
    }
    if (canonicalJson(comparableNode(before)) !== canonicalJson(comparableNode(node))) {
      modifiedNodeIds.push(id);
    }
  }
  for (const id of previousNodes.keys()) if (!nextNodes.has(id)) removedNodeIds.push(id);

  const previousEdges = edgesByKey(previous);
  const nextEdges = edgesByKey(next);
  const addedEdges: EdgeKey[] = [];
  const removedEdges: EdgeKey[] = [];
  const modifiedEdges: EdgeKey[] = [];
  for (const [key, edge] of nextEdges) {
    const before = previousEdges.get(key);
    const identity: EdgeKey = { from: edge.from, type: edge.type, to: edge.to };
    if (!before) {
      addedEdges.push(identity);
      continue;
    }
    if (canonicalJson(comparableEdge(before)) !== canonicalJson(comparableEdge(edge))) {
      modifiedEdges.push(identity);
    }
  }
  for (const [key, edge] of previousEdges) {
    if (!nextEdges.has(key)) removedEdges.push({ from: edge.from, type: edge.type, to: edge.to });
  }

  const changedMetadata = METADATA_FIELDS.filter(
    (field) =>
      canonicalJson((previous[field] ?? []) as CanonicalValue) !==
      canonicalJson((next[field] ?? []) as CanonicalValue),
  );

  // Two cases cannot be narrowed from these inputs (README, "Conservative
  // fallbacks"): a global constraint reaches every bundle without an incoming
  // edge, and graph-wide metadata has no edge to traverse at all.
  const conservativeReasons: string[] = [];
  const touchedNodeIds = [...addedNodeIds, ...removedNodeIds, ...modifiedNodeIds].sort();
  const globalIds = touchedNodeIds.filter(
    (id) => isGlobalConstraint(previousNodes.get(id)) || isGlobalConstraint(nextNodes.get(id)),
  );
  if (globalIds.length > 0) {
    conservativeReasons.push(
      `GLOBAL_CONSTRAINT_CHANGED: ${globalIds.join(', ')} applies to every bundle regardless of edges.`,
    );
  }
  if (changedMetadata.length > 0) {
    conservativeReasons.push(
      `GRAPH_METADATA_CHANGED: ${changedMetadata.join(', ')} changed; the blast radius is not expressible as node edges.`,
    );
  }

  return {
    addedNodeIds: addedNodeIds.sort(),
    removedNodeIds: removedNodeIds.sort(),
    modifiedNodeIds: modifiedNodeIds.sort(),
    addedEdges: sortEdges(addedEdges),
    removedEdges: sortEdges(removedEdges),
    modifiedEdges: sortEdges(modifiedEdges),
    changedMetadata: [...changedMetadata].sort(),
    conservative: conservativeReasons.length > 0,
    conservativeReasons: conservativeReasons.sort(),
  };
}

/**
 * Potentially affected tasks and components for a proposed revision.
 *
 * @throws ImpactInputError when a graph is malformed or the pair crosses
 *   projects. A rejected input never looks like a successful empty impact.
 */
export function computeImpact(previous: RequirementsGraph, next: RequirementsGraph): ImpactResult {
  const diff = diffGraphs(previous, next);
  const previousNodes = nodesById(previous);
  const nextNodes = nodesById(next);
  const kindOf = (id: string): GraphNode['kind'] | null =>
    nextNodes.get(id)?.kind ?? previousNodes.get(id)?.kind ?? null;

  // changedIds: changed nodes plus BOTH endpoints of every changed edge,
  // including an endpoint that no longer exists in next. Seeding both endpoints
  // is what stops a deleted edge from hiding its former dependents.
  const changed = new Set<string>([
    ...diff.addedNodeIds,
    ...diff.removedNodeIds,
    ...diff.modifiedNodeIds,
  ]);
  for (const edge of [...diff.addedEdges, ...diff.removedEdges, ...diff.modifiedEdges]) {
    changed.add(edge.from);
    changed.add(edge.to);
  }
  const changedIds = [...changed].sort();

  const allTaskIds = new Set<string>();
  const allComponentIds = new Set<string>();
  for (const nodes of [previousNodes, nextNodes]) {
    for (const node of nodes.values()) {
      if (node.kind === 'task') allTaskIds.add(node.id);
      if (node.kind === 'component') allComponentIds.add(node.id);
    }
  }

  if (diff.conservative) {
    return {
      changedIds,
      affectedTaskIds: [...allTaskIds].sort(),
      affectedComponentIds: [...allComponentIds].sort(),
    };
  }

  // Union of old and new edges, followed backwards: "who depends on this".
  const dependents = new Map<string, Set<string>>();
  const affectsTargets = new Map<string, Set<string>>();
  for (const graph of [previous, next]) {
    for (const edge of graph.edges) {
      const bucket = dependents.get(edge.to) ?? new Set<string>();
      bucket.add(edge.from);
      dependents.set(edge.to, bucket);
      if (edge.type === 'affects') {
        const targets = affectsTargets.get(edge.from) ?? new Set<string>();
        targets.add(edge.to);
        affectsTargets.set(edge.from, targets);
      }
    }
  }

  const reached = new Set<string>();
  const frontier = [...changedIds];
  while (frontier.length > 0) {
    const current = frontier.shift() as string;
    if (reached.has(current)) continue;
    reached.add(current);
    for (const dependent of [...(dependents.get(current) ?? [])].sort()) {
      if (!reached.has(dependent)) frontier.push(dependent);
    }
  }

  const affectedTaskIds = [...reached].filter((id) => kindOf(id) === 'task').sort();
  const affectedComponentIds = new Set<string>(
    [...reached].filter((id) => kindOf(id) === 'component'),
  );
  // Reporting expansion only: an affected task's own components are listed, but
  // that step is not traversed further, so a shared component cannot drag in
  // every other task touching it.
  for (const taskId of affectedTaskIds) {
    for (const componentId of affectsTargets.get(taskId) ?? []) {
      if (kindOf(componentId) === 'component') affectedComponentIds.add(componentId);
    }
  }

  return {
    changedIds,
    affectedTaskIds,
    affectedComponentIds: [...affectedComponentIds].sort(),
  };
}
