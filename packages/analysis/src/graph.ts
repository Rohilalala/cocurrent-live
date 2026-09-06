/**
 * Deterministic index over one approved specification revision.
 *
 * Only explicit approved edges are followed. Nothing is inferred from names, text or
 * file contents, and every returned collection is sorted so that repeated calls with
 * reordered input produce byte-identical output.
 */
import type { ApprovedGraph, GraphNode } from './types.js';
import type { PathPattern } from './paths.js';
import { matchesPattern, parsePathPattern, sortUnique } from './paths.js';

export type GraphPathProblem = { nodeId: string; raw: string; code: string; message: string };

export type GraphIndex = {
  specRevision: number;
  nodesById: Map<string, GraphNode>;
  /** Node id -> parsed, supported path patterns declared by that node. */
  patternsByNode: Map<string, PathPattern[]>;
  /** Contract id -> component ids that provide it (`provides` edges). */
  providersOf: Map<string, string[]>;
  /** Contract id -> component ids that consume it (`consumes` edges). */
  consumersOf: Map<string, string[]>;
  /** Component id -> task ids that declare `affects` on it. */
  tasksAffecting: Map<string, string[]>;
  /** Acceptance id -> check ids (`verified_by`). */
  checksFor: Map<string, string[]>;
  /** Check id -> acceptance ids that the check verifies. */
  acceptancesFor: Map<string, string[]>;
  /**
   * Reverse directions of the same approved edges, added so a consumer can walk from an
   * executed check back to the records it actually bears on without re-scanning `edges`
   * or inferring anything from names. Every one is built from an EXPLICIT edge.
   */
  /** Acceptance id -> requirement ids that declare it (`accepted_by`). */
  requirementsFor: Map<string, string[]>;
  /** Requirement id -> acceptance ids (`accepted_by`). */
  acceptancesOf: Map<string, string[]>;
  /** Requirement id -> task ids that implement it (`implements`). */
  implementorsOf: Map<string, string[]>;
  /** Task id -> component ids it declares `affects` on. */
  componentsAffectedBy: Map<string, string[]>;
  /** Component id -> contract ids it provides. */
  contractsProvidedBy: Map<string, string[]>;
  /** Component id -> contract ids it consumes. */
  contractsConsumedBy: Map<string, string[]>;
  /** Approved path patterns that could not be parsed; kept visible, never silently dropped. */
  pathProblems: GraphPathProblem[];
};

function push(map: Map<string, string[]>, key: string, value: string): void {
  const existing = map.get(key);
  if (existing === undefined) map.set(key, [value]);
  else existing.push(value);
}

function sortValues(map: Map<string, string[]>): void {
  for (const [key, values] of map) map.set(key, sortUnique(values));
}

export function indexGraph(graph: ApprovedGraph): GraphIndex {
  const nodesById = new Map<string, GraphNode>();
  for (const node of [...graph.nodes].toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    nodesById.set(node.id, node);
  }
  const patternsByNode = new Map<string, PathPattern[]>();
  const pathProblems: GraphPathProblem[] = [];
  for (const [id, node] of nodesById) {
    const patterns: PathPattern[] = [];
    for (const raw of [...node.paths].toSorted()) {
      const parsed = parsePathPattern(raw);
      if (parsed.ok) patterns.push(parsed.value);
      else pathProblems.push({ nodeId: id, raw, code: parsed.code, message: parsed.message });
    }
    patternsByNode.set(id, patterns);
  }
  const providersOf = new Map<string, string[]>();
  const consumersOf = new Map<string, string[]>();
  const tasksAffecting = new Map<string, string[]>();
  const checksFor = new Map<string, string[]>();
  const acceptancesFor = new Map<string, string[]>();
  const requirementsFor = new Map<string, string[]>();
  const acceptancesOf = new Map<string, string[]>();
  const implementorsOf = new Map<string, string[]>();
  const componentsAffectedBy = new Map<string, string[]>();
  const contractsProvidedBy = new Map<string, string[]>();
  const contractsConsumedBy = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!nodesById.has(edge.from) || !nodesById.has(edge.to)) continue;
    if (edge.type === 'provides') {
      push(providersOf, edge.to, edge.from);
      push(contractsProvidedBy, edge.from, edge.to);
    }
    if (edge.type === 'consumes') {
      push(consumersOf, edge.to, edge.from);
      push(contractsConsumedBy, edge.from, edge.to);
    }
    if (edge.type === 'affects') {
      push(tasksAffecting, edge.to, edge.from);
      push(componentsAffectedBy, edge.from, edge.to);
    }
    if (edge.type === 'implements') push(implementorsOf, edge.to, edge.from);
    if (edge.type === 'accepted_by') {
      push(acceptancesOf, edge.from, edge.to);
      push(requirementsFor, edge.to, edge.from);
    }
    if (edge.type === 'verified_by') {
      push(checksFor, edge.from, edge.to);
      push(acceptancesFor, edge.to, edge.from);
    }
  }
  sortValues(providersOf);
  sortValues(consumersOf);
  sortValues(tasksAffecting);
  sortValues(checksFor);
  sortValues(acceptancesFor);
  sortValues(requirementsFor);
  sortValues(acceptancesOf);
  sortValues(implementorsOf);
  sortValues(componentsAffectedBy);
  sortValues(contractsProvidedBy);
  sortValues(contractsConsumedBy);
  return {
    specRevision: graph.specRevision,
    nodesById,
    patternsByNode,
    providersOf,
    consumersOf,
    tasksAffecting,
    checksFor,
    acceptancesFor,
    requirementsFor,
    acceptancesOf,
    implementorsOf,
    componentsAffectedBy,
    contractsProvidedBy,
    contractsConsumedBy,
    pathProblems,
  };
}

/** Approved node ids whose declared paths select this observed file. */
export function nodesMatchingFile(index: GraphIndex, file: PathPattern): string[] {
  const matched: string[] = [];
  for (const [id, patterns] of index.patternsByNode) {
    if (patterns.some((pattern) => matchesPattern(pattern, file))) matched.push(id);
  }
  return sortUnique(matched);
}

/** Contract ids among the approved nodes selecting this observed file. */
export function contractsMatchingFile(index: GraphIndex, file: PathPattern): string[] {
  return nodesMatchingFile(index, file).filter((id) => index.nodesById.get(id)?.kind === 'contract');
}

/**
 * Ids a consumer of `contractId` should be told about: the consuming components and the
 * tasks explicitly declared to affect them. This is an approved-mapping lookup, never a
 * claim that those consumers are broken.
 */
export function mappedConsumerIds(index: GraphIndex, contractId: string): string[] {
  const components = index.consumersOf.get(contractId) ?? [];
  const ids: string[] = [...components];
  for (const component of components) ids.push(...(index.tasksAffecting.get(component) ?? []));
  return sortUnique(ids);
}

/** Component ids that provide `contractId`, plus the tasks declared to affect them. */
export function mappedProviderIds(index: GraphIndex, contractId: string): string[] {
  const components = index.providersOf.get(contractId) ?? [];
  const ids: string[] = [...components];
  for (const component of components) ids.push(...(index.tasksAffecting.get(component) ?? []));
  return sortUnique(ids);
}

/**
 * Every approved record an executed check actually bears on, reached by walking EXPLICIT
 * approved edges only:
 *
 *   check <- verified_by <- acceptance <- accepted_by <- requirement
 *   requirement <- implements <- task -> affects -> component -> provides/consumes -> contract
 *
 * Nothing is inferred from names, text or file contents, and no identifier is invented: a
 * graph that does not declare an edge simply yields fewer ids. Membership here is a mapping
 * fact, never a claim that the named record is broken.
 */
export function approvedRecordsBearingOnCheck(index: GraphIndex, checkId: string): string[] {
  const acceptances = index.acceptancesFor.get(checkId) ?? [];
  const requirements = acceptances.flatMap((id) => index.requirementsFor.get(id) ?? []);
  const tasks = requirements.flatMap((id) => index.implementorsOf.get(id) ?? []);
  const components = tasks.flatMap((id) => index.componentsAffectedBy.get(id) ?? []);
  const contracts = components.flatMap((id) => [
    ...(index.contractsProvidedBy.get(id) ?? []),
    ...(index.contractsConsumedBy.get(id) ?? []),
  ]);
  return sortUnique([checkId, ...acceptances, ...requirements, ...tasks, ...components, ...contracts]);
}
