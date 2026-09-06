/**
 * Deterministic mandatory context selection.
 *
 * Implements the mandatory half of docs/CONTEXT-ENGINE.md: explicit typed-edge
 * closure from declared task IDs, stable ordering, byte budgeting and blocked
 * results. Nothing here infers a dependency from wording, embeddings or a
 * model call; only approved edges are followed.
 *
 * Dependencies: node:crypto for SHA-256 only. No HTTP, database, filesystem or
 * native-model imports, so apps/server can wrap this behind ContextService.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical.ts';
import type {
  BlockedReason,
  ContextBundle,
  ContextLimits,
  ContractBoundary,
  GraphEdge,
  GraphNode,
  Intent,
  RequirementsGraph,
} from './types.ts';

/** Bump when the rendered layout changes; it is part of the bundle hash. */
export const RENDERING_VERSION = 'ctx-render-0.1.0';

/** docs/CONTEXT-ENGINE.md default: 24KiB of rendered UTF-8. */
export const DEFAULT_BUDGET_BYTES = 24576;

interface GraphIndex {
  nodes: Map<string, GraphNode>;
  /** `${from} ${type}` -> sorted target IDs. */
  outgoing: Map<string, string[]>;
  /** `${to} ${type}` -> sorted source IDs. */
  incoming: Map<string, string[]>;
}

function indexGraph(graph: RequirementsGraph): GraphIndex {
  const nodes = new Map<string, GraphNode>();
  for (const node of graph.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string): void => {
    const bucket = map.get(key) ?? [];
    if (!bucket.includes(value)) bucket.push(value);
    map.set(key, bucket);
  };
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    push(outgoing, `${edge.from} ${edge.type}`, edge.to);
    push(incoming, `${edge.to} ${edge.type}`, edge.from);
  }
  for (const map of [outgoing, incoming]) for (const [key, value] of map) map.set(key, [...value].sort());
  return { nodes, outgoing, incoming };
}

function targets(index: GraphIndex, from: string, type: GraphEdge['type']): string[] {
  return index.outgoing.get(`${from} ${type}`) ?? [];
}

function origins(index: GraphIndex, to: string, type: GraphEdge['type']): string[] {
  return index.incoming.get(`${to} ${type}`) ?? [];
}

function kindOf(index: GraphIndex, id: string): GraphNode['kind'] | null {
  return index.nodes.get(id)?.kind ?? null;
}

function sortedIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

function renderNodeHeader(node: GraphNode): string {
  return `${node.id} [${node.priority}/${node.verification}] ${node.title}`;
}

function renderPaths(node: GraphNode): string[] {
  return node.paths.length > 0 ? [`  paths: ${[...node.paths].sort().join(', ')}`] : [];
}

function renderSources(node: GraphNode): string[] {
  return node.sourceRefs.length > 0 ? [`  source: ${[...node.sourceRefs].sort().join(', ')}`] : [];
}

/**
 * Compute the mandatory context bundle for an explicit intent.
 *
 * The closure is intentionally narrow: components come from the seed tasks'
 * own `affects` edges, so a frontend task receives the shared contract and its
 * counterpart IDs without the counterpart component's implementation detail.
 * (Assumption flagged for coordinator review; docs/CONTEXT-ENGINE.md does not
 * state whether a requirement's `affects` edges should widen the closure.)
 */
export function buildContext(
  approvedGraph: RequirementsGraph,
  intent: Intent,
  limits: ContextLimits = {},
): ContextBundle {
  const budgetBytes = limits.budgetBytes ?? DEFAULT_BUDGET_BYTES;
  const index = indexGraph(approvedGraph);
  const blockedReasons: BlockedReason[] = [];

  const seedIds = sortedIds(intent.taskIds);
  if (seedIds.length === 0) {
    blockedReasons.push({
      code: 'INVALID_INPUT',
      message: 'Intent declares no task IDs; the server cannot infer the task from prose.',
      ids: [],
    });
  }
  const unknownSeeds = seedIds.filter((id) => !index.nodes.has(id));
  const nonTaskSeeds = seedIds.filter((id) => index.nodes.has(id) && kindOf(index, id) !== 'task');
  if (unknownSeeds.length > 0) {
    blockedReasons.push({
      code: 'UNKNOWN_TASK_ID',
      message: `Intent references IDs that do not exist in this approved revision: ${unknownSeeds.join(', ')}.`,
      ids: unknownSeeds,
    });
  }
  if (nonTaskSeeds.length > 0) {
    blockedReasons.push({
      code: 'NOT_A_TASK',
      message: `Intent task IDs must name task records: ${nonTaskSeeds.join(', ')}.`,
      ids: nonTaskSeeds,
    });
  }

  const tasks = seedIds.filter((id) => kindOf(index, id) === 'task');
  const requirements = sortedIds(tasks.flatMap((id) => targets(index, id, 'implements')));
  const components = sortedIds(tasks.flatMap((id) => targets(index, id, 'affects')));
  const contracts = sortedIds(
    components.flatMap((id) => [...targets(index, id, 'provides'), ...targets(index, id, 'consumes')]),
  );
  const acceptances = sortedIds(requirements.flatMap((id) => targets(index, id, 'accepted_by')));
  const checks = sortedIds(acceptances.flatMap((id) => targets(index, id, 'verified_by')));

  // governed_by closure over every governable record, with a visited set.
  const governed = new Set<string>();
  const frontier = [...tasks, ...requirements, ...components, ...contracts];
  const visited = new Set<string>();
  while (frontier.length > 0) {
    const current = frontier.shift() as string;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const target of targets(index, current, 'governed_by')) {
      if (!governed.has(target)) {
        governed.add(target);
        frontier.push(target);
      }
    }
  }
  // Global rules apply to every bundle regardless of edges (docs/PRODUCT-RULES.md R05).
  const globals = sortedIds(
    approvedGraph.nodes
      .filter((node) => node.kind === 'constraint' && node.tags.includes('global'))
      .map((node) => node.id),
  );
  const rules = sortedIds([...governed, ...globals]);

  const prerequisiteTaskIds = sortedIds(tasks.flatMap((id) => targets(index, id, 'depends_on'))).filter(
    (id) => !tasks.includes(id),
  );

  const mandatoryIds = sortedIds([...tasks, ...requirements, ...components, ...contracts, ...acceptances, ...checks, ...rules]);

  const contractBoundaries: ContractBoundary[] = contracts.map((contractId) => {
    const providerComponentIds = origins(index, contractId, 'provides');
    const consumerComponentIds = origins(index, contractId, 'consumes');
    const tasksFor = (componentIds: string[]): string[] =>
      sortedIds(componentIds.flatMap((componentId) => origins(index, componentId, 'affects'))).filter(
        (id) => kindOf(index, id) === 'task',
      );
    return {
      contractId,
      providerComponentIds,
      providerTaskIds: tasksFor(providerComponentIds),
      consumerComponentIds,
      consumerTaskIds: tasksFor(consumerComponentIds),
    };
  });
  const unprovided = contractBoundaries.filter((boundary) => boundary.providerComponentIds.length === 0);
  if (unprovided.length > 0) {
    blockedReasons.push({
      code: 'MISSING_CONTRACT_PROVIDER',
      message: `Mandatory contracts have no declared provider: ${unprovided.map((boundary) => boundary.contractId).join(', ')}.`,
      ids: unprovided.map((boundary) => boundary.contractId),
    });
  }

  // Explicitly declared intent IDs are checked, never silently accepted.
  const declared = sortedIds([...(intent.requirementIds ?? []), ...(intent.contractIds ?? [])]);
  const unknownDeclared = declared.filter((id) => !index.nodes.has(id));
  const outsideClosure = declared.filter((id) => index.nodes.has(id) && !mandatoryIds.includes(id));
  if (unknownDeclared.length > 0) {
    blockedReasons.push({
      code: 'UNKNOWN_INTENT_ID',
      message: `Intent references IDs that do not exist in this approved revision: ${unknownDeclared.join(', ')}.`,
      ids: unknownDeclared,
    });
  }
  if (outsideClosure.length > 0) {
    blockedReasons.push({
      code: 'INTENT_ID_OUTSIDE_CLOSURE',
      message: `Intent claims IDs that the approved edges do not connect to the declared tasks: ${outsideClosure.join(', ')}.`,
      ids: outsideClosure,
    });
  }

  const unsafePlannedPaths = (intent.plannedPaths ?? []).filter(
    (path) => path.length === 0 || path.startsWith('/') || path.split('/').includes('..'),
  );
  if (unsafePlannedPaths.length > 0) {
    blockedReasons.push({
      code: 'INVALID_INPUT',
      message: `Planned paths must be repository-relative: ${[...unsafePlannedPaths].sort().join(', ')}.`,
      ids: [],
    });
  }

  const renderedContext = render(index, {
    tasks,
    requirements,
    components,
    contracts,
    acceptances,
    checks,
    rules,
    prerequisiteTaskIds,
    contractBoundaries,
  });
  const renderedBytes = Buffer.byteLength(renderedContext, 'utf8');
  if (renderedBytes > budgetBytes) {
    // Never truncate: a half interface or a dropped must constraint is worse
    // than a blocked result the human can narrow.
    blockedReasons.push({
      code: 'CONTEXT_TOO_LARGE',
      message: `Mandatory context is ${renderedBytes} rendered UTF-8 bytes, above the ${budgetBytes} byte budget. Narrow the task scope or approve a concise reviewed contract; mandatory records are not truncated.`,
      ids: mandatoryIds,
    });
  }

  const bundleHash = createHash('sha256')
    .update(
      canonicalJson({
        renderingVersion: RENDERING_VERSION,
        projectId: approvedGraph.projectId,
        revision: approvedGraph.baseRevision,
        mandatoryIds,
        prerequisiteTaskIds,
        contractBoundaries: contractBoundaries.map((boundary) => ({ ...boundary })),
        renderedContext,
      }),
    )
    .digest('hex');

  return {
    revision: approvedGraph.baseRevision,
    renderingVersion: RENDERING_VERSION,
    mandatoryIds,
    includedIds: mandatoryIds,
    // Optional relevance ranking and deferral is CTX-02 scope; this revision
    // selects mandatory records only and reports nothing as deferred.
    deferredIds: [],
    prerequisiteTaskIds,
    contractBoundaries,
    renderedContext,
    renderedBytes,
    budgetBytes,
    bundleHash,
    blocked: blockedReasons.length > 0,
    blockedReasons: [...blockedReasons].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)),
  };
}

interface RenderInput {
  tasks: string[];
  requirements: string[];
  components: string[];
  contracts: string[];
  acceptances: string[];
  checks: string[];
  rules: string[];
  prerequisiteTaskIds: string[];
  contractBoundaries: ContractBoundary[];
}

/** Stable section order from docs/CONTEXT-ENGINE.md; IDs sorted within sections. */
function render(index: GraphIndex, input: RenderInput): string {
  const lines: string[] = [];
  const node = (id: string): GraphNode | null => index.nodes.get(id) ?? null;

  lines.push(`# TASK`);
  for (const id of input.tasks) {
    const task = node(id);
    if (!task) continue;
    lines.push(renderNodeHeader(task), `  ${task.description}`, ...renderPaths(task), ...renderSources(task));
  }

  lines.push('', '# REQUIREMENTS');
  for (const id of input.requirements) {
    const requirement = node(id);
    if (!requirement) continue;
    lines.push(renderNodeHeader(requirement), `  ${requirement.description}`, ...renderSources(requirement));
  }

  lines.push('', '# AFFECTED COMPONENTS');
  for (const id of input.components) {
    const component = node(id);
    if (!component) continue;
    lines.push(renderNodeHeader(component), `  ${component.description}`, ...renderPaths(component));
  }

  lines.push('', '# INTERFACES');
  for (const boundary of input.contractBoundaries) {
    const contract = node(boundary.contractId);
    if (!contract) continue;
    lines.push(renderNodeHeader(contract), `  ${contract.description}`, ...renderPaths(contract));
    lines.push(`  contract: ${contract.details.contractText}`);
    lines.push(
      `  provided by: ${boundary.providerComponentIds.join(', ') || 'NONE'}` +
        (boundary.providerTaskIds.length > 0 ? ` (tasks ${boundary.providerTaskIds.join(', ')})` : ''),
    );
    lines.push(
      `  consumed by: ${boundary.consumerComponentIds.join(', ') || 'NONE'}` +
        (boundary.consumerTaskIds.length > 0 ? ` (tasks ${boundary.consumerTaskIds.join(', ')})` : ''),
    );
  }

  lines.push('', '# CONSTRAINTS AND DECISIONS');
  for (const id of input.rules) {
    const rule = node(id);
    if (!rule) continue;
    const scope = rule.tags.includes('global') ? ' [global]' : '';
    lines.push(`${renderNodeHeader(rule)}${scope}`, `  ${rule.description}`, ...renderSources(rule));
  }

  lines.push('', '# ACCEPTANCE AND CHECKS');
  for (const id of input.acceptances) {
    const acceptance = node(id);
    if (!acceptance) continue;
    lines.push(renderNodeHeader(acceptance), `  ${acceptance.details.acceptanceText}`);
    for (const checkId of targets(index, id, 'verified_by')) {
      const check = node(checkId);
      if (!check) continue;
      lines.push(`  verified by ${check.id} profile=${check.details.checkProfileId} (${check.verification})`);
    }
    if (acceptance.verification === 'manual') {
      lines.push('  manual criterion: no automated check can report this as verified.');
    }
  }
  for (const id of input.checks) {
    if (input.acceptances.some((acceptanceId) => targets(index, acceptanceId, 'verified_by').includes(id))) continue;
    const check = node(id);
    if (check) lines.push(`${renderNodeHeader(check)} profile=${check.details.checkProfileId}`);
  }

  lines.push('', '# PREREQUISITE TASKS');
  if (input.prerequisiteTaskIds.length === 0) {
    lines.push('none declared');
  } else {
    for (const id of input.prerequisiteTaskIds) {
      const task = node(id);
      lines.push(`${id}: ${task ? task.title : 'unknown task'}`);
    }
    lines.push(
      'Prerequisite completion state is not evaluated in this revision; the caller must apply the approved task-order rule.',
    );
  }

  lines.push('', '# FINDINGS');
  lines.push('none supplied: live findings are delivered by packages/analysis after integration.');

  return lines.join('\n');
}
