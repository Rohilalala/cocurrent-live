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
import { canonicalJson } from './canonical.js';
import type { CanonicalValue } from './canonical.js';
import { selectContext, tasksDelivering } from './select.js';
import { parseProposal } from './shape.js';
import type { GraphEdge, GraphNode, ImpactResult, RequirementsGraph } from './types.js';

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

/**
 * Rejected input. A malformed, ambiguous or cross-project pair never returns
 * empty impact.
 */
export class ImpactInputError extends Error {
  readonly code: 'INVALID_INPUT' | 'PROJECT_MISMATCH' | 'AMBIGUOUS_IDENTITY';

  constructor(code: 'INVALID_INPUT' | 'PROJECT_MISMATCH' | 'AMBIGUOUS_IDENTITY', message: string) {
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
  return [...edges].toSorted((a, b) => {
    const left = edgeKeyString(a);
    const right = edgeKeyString(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Index nodes by ID. Ambiguous input is rejected before this runs, so no
 * occurrence-precedence rule (first, last or sorted) can decide which record a
 * repeated ID means.
 */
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

/** IDs that occur more than once, sorted. */
function repeated(values: string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) twice.add(value);
    seen.add(value);
  }
  return [...twice].toSorted();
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
    paths: [...new Set(node.paths)].toSorted(),
    tags: [...new Set(node.tags)].toSorted(),
    sourceRefs: [...new Set(node.sourceRefs)].toSorted(),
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
    sourceRefs: [...new Set(edge.sourceRefs)].toSorted(),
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
      const codes = [...new Set(shape.diagnostics.map((diagnostic) => diagnostic.code))].toSorted();
      throw new ImpactInputError(
        'INVALID_INPUT',
        `The ${label} graph does not satisfy the v0.2.0 document shape (${codes.join(', ')}); impact cannot be computed.`,
      );
    }
  }
  for (const [label, graph] of [
    ['previous', previous],
    ['next', next],
  ] as const) {
    // parseProposal checks shape, and the schema permits a repeated ID, so
    // shape validity cannot establish a unique graph identity. An ambiguous
    // graph is refused here rather than resolved by array order: identical
    // duplicates are refused too, because normalizing them silently would hide
    // the same defect.
    const duplicateNodeIds = repeated(graph.nodes.map((node) => node.id));
    if (duplicateNodeIds.length > 0) {
      throw new ImpactInputError(
        'AMBIGUOUS_IDENTITY',
        `The ${label} graph declares these node IDs more than once: ${duplicateNodeIds.join(', ')}. One ID must name one record before impact can be computed; fix the proposal (validateProposal reports DUPLICATE_ID).`,
      );
    }
    const duplicateEdges = repeated(graph.edges.map((edge) => edgeKeyString(edge)));
    if (duplicateEdges.length > 0) {
      throw new ImpactInputError(
        'AMBIGUOUS_IDENTITY',
        `The ${label} graph declares these edge triples more than once: ${duplicateEdges.join('; ')}. An edge triple must name one relationship before impact can be computed (validateProposal reports DUPLICATE_EDGE).`,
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
  const touchedNodeIds = [...addedNodeIds, ...removedNodeIds, ...modifiedNodeIds].toSorted();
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
    addedNodeIds: addedNodeIds.toSorted(),
    removedNodeIds: removedNodeIds.toSorted(),
    modifiedNodeIds: modifiedNodeIds.toSorted(),
    addedEdges: sortEdges(addedEdges),
    removedEdges: sortEdges(removedEdges),
    modifiedEdges: sortEdges(modifiedEdges),
    changedMetadata: [...changedMetadata].toSorted(),
    conservative: conservativeReasons.length > 0,
    conservativeReasons: conservativeReasons.toSorted(),
  };
}

/**
 * Every record whose content can change what `buildContext` delivers for one
 * task: the mandatory closure, the optional candidates and their supporting
 * rules, and the prerequisite tasks rendered by ID and title.
 *
 * Computed with the same private selection the approved entry point uses, at an
 * unlimited budget, so a record that a budgeted session would have deferred
 * still counts — a deferred record is
 * named in the rendering, and no cache here can prove what a live session
 * received. Contract counterparts are deliberately excluded: only their IDs are
 * rendered, and a change to the edge that names them shows up as a changed edge
 * endpoint instead.
 *
 * One pass per task, so `computeImpact` calls it only for the tasks `tasksDelivering` cannot
 * settle, which a graph that follows the relation rules has none of.
 */
function deliveredRecordIds(graph: RequirementsGraph, taskId: string): string[] {
  // The PRIVATE selection path with no revision: impact analyses unapproved
  // proposals, so it must never fabricate an ApprovedSpecRef to reach the
  // public wrapper, and there is no second selector to drift from.
  const selection = selectContext(graph, { taskIds: [taskId] }, { budgetBytes: Number.MAX_SAFE_INTEGER }, null);
  return [...selection.includedIds, ...selection.deferredIds, ...selection.prerequisiteTaskIds];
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
  /**
   * Both classifications are kept when an ID denotes different kinds in the two
   * graphs. Dropping the historical kind would silently lose a task or
   * component that still existed in the previous revision. This is a local
   * consistency rule for impact only: it authorizes no retirement and does not
   * solve stable-meaning validation.
   */
  const kindsOf = (id: string): Set<GraphNode['kind']> => {
    const kinds = new Set<GraphNode['kind']>();
    const before = previousNodes.get(id)?.kind;
    const after = nextNodes.get(id)?.kind;
    if (before) kinds.add(before);
    if (after) kinds.add(after);
    return kinds;
  };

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
  const changedIds = [...changed].toSorted();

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
      affectedTaskIds: [...allTaskIds].toSorted(),
      affectedComponentIds: [...allComponentIds].toSorted(),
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
  // The frontier grows while it is read; taking from its front would cost the square.
  for (const current of frontier) {
    if (reached.has(current)) continue;
    reached.add(current);
    for (const dependent of [...(dependents.get(current) ?? [])].toSorted()) {
      if (!reached.has(dependent)) frontier.push(dependent);
    }
  }

  const affectedTasks = new Set<string>([...reached].filter((id) => kindsOf(id).has('task')));
  // Inverse reachability alone misses records that reach a task through the
  // context engine's own selection: optional relevance is undirected, and a
  // supporting rule can sit outside any inverse path. So a task whose delivered
  // record set intersects changedIds is potentially affected too. computeImpact
  // has no active intent or budget cache, so the set is that of an unlimited
  // budget: that is conservative on purpose, because nothing here can prove
  // which optional records a real session actually received.
  for (const [graph, nodes] of [
    [previous, previousNodes],
    [next, nextNodes],
  ] as const) {
    const { delivering, unsettled } = tasksDelivering(graph, changed);
    for (const node of nodes.values()) {
      if (node.kind !== 'task' || affectedTasks.has(node.id)) continue;
      if (
        delivering.has(node.id) ||
        (unsettled.has(node.id) && deliveredRecordIds(graph, node.id).some((id) => changed.has(id)))
      ) {
        affectedTasks.add(node.id);
      }
    }
  }

  const affectedTaskIds = [...affectedTasks].toSorted();
  const affectedComponentIds = new Set<string>(
    [...reached].filter((id) => kindsOf(id).has('component')),
  );
  // Reporting expansion only: an affected task's own components are listed, but
  // that step is not traversed further, so a shared component cannot drag in
  // every other task touching it.
  for (const taskId of affectedTaskIds) {
    for (const componentId of affectsTargets.get(taskId) ?? []) {
      if (kindsOf(componentId).has('component')) affectedComponentIds.add(componentId);
    }
  }

  return {
    changedIds,
    affectedTaskIds,
    affectedComponentIds: [...affectedComponentIds].toSorted(),
  };
}
