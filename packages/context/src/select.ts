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
import { canonicalJson } from './canonical.js';
import { CANDIDATE_KINDS, MAX_CANDIDATE_DISTANCE, rankOptionalCandidates } from './optional.js';
import type { OptionalCandidate } from './optional.js';
import { isSafePath } from './validate.js';
import type {
  BlockedReason,
  ContextLimits,
  ContractBoundary,
  GraphEdge,
  GraphNode,
  Intent,
  RequirementsGraph,
  Selection,
} from './types.js';

/** Bump when the rendered layout changes; it is part of the bundle hash. */
export const RENDERING_VERSION = 'ctx-render-0.5.0';

/** docs/CONTEXT-ENGINE.md default: 24KiB of rendered UTF-8. */
export const DEFAULT_BUDGET_BYTES = 24576;

interface GraphIndex {
  nodes: Map<string, GraphNode>;
  /** `${from} ${type}` -> sorted target IDs. */
  outgoing: Map<string, string[]>;
  /** `${to} ${type}` -> sorted source IDs. */
  incoming: Map<string, string[]>;
}

/** A set, not a list searched on every push: one record may hold every edge of the graph. */
function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  map.set(key, (map.get(key) ?? new Set<string>()).add(value));
}

function sortedValues(map: Map<string, Set<string>>): Map<string, string[]> {
  return new Map([...map].map(([key, value]) => [key, [...value].toSorted()]));
}

function indexGraph(graph: RequirementsGraph): GraphIndex {
  const nodes = new Map<string, GraphNode>();
  for (const node of graph.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    addTo(outgoing, `${edge.from} ${edge.type}`, edge.to);
    addTo(incoming, `${edge.to} ${edge.type}`, edge.from);
  }
  return { nodes, outgoing: sortedValues(outgoing), incoming: sortedValues(incoming) };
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
  return [...new Set(ids)].toSorted();
}

/**
 * The edges a task's mandatory closure follows, by the role a record has been reached in. The
 * same walk as `selectContext`, written as data so it can be run backwards; change them together.
 */
const CLOSURE_STEPS = {
  task: [['implements', 'requirement'], ['affects', 'component'], ['governed_by', 'rule']],
  requirement: [['accepted_by', 'acceptance'], ['governed_by', 'rule']],
  component: [['provides', 'contract'], ['consumes', 'contract'], ['governed_by', 'rule']],
  contract: [['governed_by', 'rule']],
  acceptance: [['verified_by', 'check']],
  check: [],
  rule: [['governed_by', 'rule']],
} as const satisfies Record<string, readonly (readonly [GraphEdge['type'], string])[]>;

type Role = keyof typeof CLOSURE_STEPS;

/** Every task whose mandatory closure holds one of `records`: one walk back from all of them. */
function tasksClosingOver(index: GraphIndex, records: Iterable<string>): Set<string> {
  const roles = Object.keys(CLOSURE_STEPS) as Role[];
  const reached = new Map<Role, Set<string>>(roles.map((role) => [role, new Set<string>()]));
  const queue: [string, Role][] = [];
  const reach = (id: string, role: Role): void => {
    const ids = reached.get(role) as Set<string>;
    if (ids.has(id)) return;
    ids.add(id);
    queue.push([id, role]);
  };
  for (const id of records) for (const role of roles) reach(id, role);
  // The queue grows while it is read.
  for (const [id, role] of queue) {
    for (const from of roles) {
      for (const [type, to] of CLOSURE_STEPS[from]) {
        if (to === role) for (const source of origins(index, id, type)) reach(source, from);
      }
    }
  }
  return new Set([...(reached.get('task') as Set<string>)].filter((id) => kindOf(index, id) === 'task'));
}

/**
 * Which tasks a selection at an unlimited budget would deliver one of `changed` to, without
 * selecting for each. `delivering` is certain. `unsettled` holds the tasks that only a selection
 * can answer, and is empty unless a `governed_by` edge breaks the relation rules: a rule that
 * governs further, or a governing record of a kind that is never an optional candidate, arrives or
 * not by the rank order of that one task.
 */
export function tasksDelivering(
  graph: RequirementsGraph,
  changed: ReadonlySet<string>,
): { delivering: Set<string>; unsettled: Set<string> } {
  const index = indexGraph(graph);
  const isCandidate = (id: string): boolean => {
    const kind = kindOf(index, id);
    return kind !== null && CANDIDATE_KINDS.includes(kind);
  };

  const neighbours = new Map<string, string[]>();
  const link = (from: string, to: string): void => {
    const bucket = neighbours.get(from);
    if (bucket) bucket.push(to);
    else neighbours.set(from, [to]);
  };
  const governing = graph.edges.filter(
    (edge) => edge.type === 'governed_by' && index.nodes.has(edge.from) && index.nodes.has(edge.to),
  );
  for (const edge of graph.edges) {
    if (!index.nodes.has(edge.from) || !index.nodes.has(edge.to)) continue;
    link(edge.from, edge.to);
    link(edge.to, edge.from);
  }
  /** `seeds` and every record close enough to one to make it an optional candidate. */
  const around = (seeds: Iterable<string>): Set<string> => {
    const found = new Set(seeds);
    let frontier = [...found];
    for (let distance = 1; distance <= MAX_CANDIDATE_DISTANCE; distance += 1) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const neighbour of neighbours.get(id) ?? []) {
          if (found.has(neighbour)) continue;
          found.add(neighbour);
          next.push(neighbour);
        }
      }
      frontier = next;
    }
    return found;
  };

  // A record another candidate is governed by may be rendered as its support and then skipped,
  // so what governs it in turn is not rendered.
  const supports = new Set(governing.filter((edge) => isCandidate(edge.from)).map((edge) => edge.to));
  const certain = [...changed].filter(isCandidate);
  const uncertain: string[] = [];
  for (const edge of governing) {
    if (!changed.has(edge.to) || !isCandidate(edge.from)) continue;
    (isCandidate(edge.to) && !supports.has(edge.from) ? certain : uncertain).push(edge.from);
  }

  const hot = new Set([...changed, ...around(certain)]);
  const maybe = around(uncertain);
  // A global rule is in every closure.
  const global = [...index.nodes.values()]
    .filter((node) => node.kind === 'constraint' && node.tags.includes('global'))
    .map((node) => node.id);
  const tasks = [...index.nodes.values()].filter((node) => node.kind === 'task').map((node) => node.id);
  const closing = (records: Set<string>): Set<string> =>
    global.some((id) => records.has(id)) ? new Set(tasks) : tasksClosingOver(index, records);

  const delivering = closing(hot);
  for (const id of tasks) {
    if (targets(index, id, 'depends_on').some((other) => other !== id && changed.has(other))) delivering.add(id);
  }
  const unsettled = new Set([...closing(maybe)].filter((id) => !delivering.has(id)));
  return { delivering, unsettled };
}

function renderNodeHeader(node: GraphNode): string {
  return `${node.id} [${node.priority}/${node.verification}] ${node.title}`;
}

function renderPaths(node: GraphNode): string[] {
  return node.paths.length > 0 ? [`  paths: ${[...node.paths].toSorted().join(', ')}`] : [];
}

function renderSources(node: GraphNode): string[] {
  return node.sourceRefs.length > 0 ? [`  source: ${[...node.sourceRefs].toSorted().join(', ')}`] : [];
}

/**
 * PRIVATE selection path, shared by the public approved entry point and by
 * preview/impact analysis.
 *
 * `revision` is the authoritative approved revision when the caller has one and
 * `null` for preview analysis of an unapproved proposal. It is part of the hash
 * input, so a preview bundle can never be mistaken for an approved one, and no
 * caller has to fabricate an ApprovedSpecRef to run a selection.
 *
 * The closure is intentionally narrow: components come from the seed tasks'
 * own `affects` edges, so a frontend task receives the shared contract and its
 * counterpart IDs without the counterpart component's implementation detail
 * (confirmed by the coordinator as C4).
 */
export function selectContext(
  approvedGraph: RequirementsGraph,
  intent: Intent,
  limits: ContextLimits = {},
  revision: number | null = null,
): Selection {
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

  // Explicitly declared intent IDs are checked per field, never silently
  // reclassified: a requirement ID that names a component is a mapping defect
  // even when that component is in the mandatory closure.
  const declaredFields: { field: 'requirementIds' | 'contractIds'; kind: GraphNode['kind']; ids: string[] }[] = [
    { field: 'requirementIds', kind: 'requirement', ids: sortedIds(intent.requirementIds ?? []) },
    { field: 'contractIds', kind: 'contract', ids: sortedIds(intent.contractIds ?? []) },
  ];
  const unknownDeclared: string[] = [];
  const wrongKind: string[] = [];
  const outsideClosure: string[] = [];
  const wrongKindMessages: string[] = [];
  for (const declaration of declaredFields) {
    for (const id of declaration.ids) {
      const kind = kindOf(index, id);
      if (kind === null) {
        unknownDeclared.push(id);
        continue;
      }
      if (kind !== declaration.kind) {
        wrongKind.push(id);
        wrongKindMessages.push(`${declaration.field} must name ${declaration.kind} records, but ${id} is a ${kind}`);
        continue;
      }
      if (!mandatoryIds.includes(id)) outsideClosure.push(id);
    }
  }
  if (unknownDeclared.length > 0) {
    blockedReasons.push({
      code: 'UNKNOWN_INTENT_ID',
      message: `Intent references IDs that do not exist in this approved revision: ${sortedIds(unknownDeclared).join(', ')}.`,
      ids: sortedIds(unknownDeclared),
    });
  }
  if (wrongKind.length > 0) {
    blockedReasons.push({
      code: 'INTENT_ID_WRONG_KIND',
      message: `${[...wrongKindMessages].toSorted().join('; ')}. Declare each ID in the field that matches its approved kind.`,
      ids: sortedIds(wrongKind),
    });
  }
  if (outsideClosure.length > 0) {
    blockedReasons.push({
      code: 'INTENT_ID_OUTSIDE_CLOSURE',
      message: `Intent claims IDs that the approved edges do not connect to the declared tasks: ${sortedIds(outsideClosure).join(', ')}.`,
      ids: sortedIds(outsideClosure),
    });
  }

  // Same repository-relative path policy as approved node paths: reject rather
  // than rewrite. This validates a declaration; it does not confine writes.
  const unsafePlannedPaths = (intent.plannedPaths ?? []).filter((path) => !isSafePath(path));
  if (unsafePlannedPaths.length > 0) {
    blockedReasons.push({
      code: 'INVALID_INPUT',
      message: `Planned paths must be repository-relative: ${[...unsafePlannedPaths].toSorted().join(', ')}.`,
      ids: [],
    });
  }

  const mandatoryText = render(index, {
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
  const mandatoryBytes = Buffer.byteLength(mandatoryText, 'utf8');

  // Mandatory content is budgeted first and is never truncated: a half
  // interface or a dropped must constraint is worse than a blocked result the
  // human can narrow. Optional records only use what is left over, and an
  // optional omission never blocks.
  let includedOptional: OptionalCandidate[] = [];
  let deferredOptional: OptionalCandidate[] = [];
  let optionalSupportIds: string[] = [];
  let renderedContext = mandatoryText;
  if (mandatoryBytes > budgetBytes) {
    blockedReasons.push({
      code: 'CONTEXT_TOO_LARGE',
      message: `Mandatory context is ${mandatoryBytes} rendered UTF-8 bytes, above the ${budgetBytes} byte budget. Narrow the task scope or approve a concise reviewed contract; mandatory records are not truncated.`,
      ids: mandatoryIds,
    });
  } else {
    const ranked = rankOptionalCandidates(approvedGraph, mandatoryIds);
    const mandatorySet = new Set(mandatoryIds);
    const assemble = (units: OptionalUnit[], deferred: OptionalCandidate[]): string =>
      mandatoryText + renderOptional(index, units) + renderDeferred(deferred);

    // An optional record and the approved rules that govern it are one
    // indivisible unit. A rendered requirement whose governing constraint was
    // deferred is a misleading fragment, so the whole unit is budgeted
    // together and the record is deferred when it does not fit. Rules already
    // mandatory, or already rendered by an earlier unit, count once.
    const units: OptionalUnit[] = [];
    const alreadyRendered = new Set<string>(mandatoryIds);
    const includedCandidates = new Set<string>();
    for (const candidate of ranked) {
      if (includedCandidates.has(candidate.id)) continue;
      const supportIds = candidate.governingIds.filter(
        (id) => !mandatorySet.has(id) && !alreadyRendered.has(id) && index.nodes.has(id),
      );
      const unit: OptionalUnit = { candidate, supportIds };
      const rest = (): OptionalCandidate[] =>
        ranked.filter((other) => !includedCandidates.has(other.id) && other.id !== candidate.id);
      // Impact analysis selects without a limit; rendering every trial there costs the square.
      if (budgetBytes < Number.MAX_SAFE_INTEGER && Buffer.byteLength(assemble([...units, unit], rest()), 'utf8') > budgetBytes) {
        // Rank order still decides what is tried; a unit that does not fit
        // defers only itself and its support, not every lower-ranked record.
        continue;
      }
      units.push(unit);
      includedCandidates.add(candidate.id);
      alreadyRendered.add(candidate.id);
      for (const id of supportIds) {
        alreadyRendered.add(id);
        includedCandidates.add(id);
      }
    }
    includedOptional = units.map((unit) => unit.candidate);
    deferredOptional = ranked.filter((candidate) => !includedCandidates.has(candidate.id));
    optionalSupportIds = units.flatMap((unit) => unit.supportIds);
    renderedContext = assemble(units, deferredOptional);
    if (Buffer.byteLength(renderedContext, 'utf8') > budgetBytes) {
      // Even the hint list does not fit beside the mandatory text. Drop the
      // rendered hints rather than any mandatory byte; deferredIds still
      // reports the relevant records.
      renderedContext = assemble(units, []);
    }
  }
  const renderedBytes = Buffer.byteLength(renderedContext, 'utf8');
  const includedIds = sortedIds([
    ...mandatoryIds,
    ...includedOptional.map((candidate) => candidate.id),
    ...optionalSupportIds,
  ]);
  const deferredIds = sortedIds(
    deferredOptional.map((candidate) => candidate.id).filter((id) => !includedIds.includes(id)),
  );

  const bundleHash = createHash('sha256')
    .update(
      canonicalJson({
        renderingVersion: RENDERING_VERSION,
        projectId: approvedGraph.projectId,
        // The authoritative approved revision, or an explicit preview marker.
        // A proposal's baseRevision is never substituted here.
        revision: revision === null ? 'preview:unapproved' : revision,
        mandatoryIds,
        includedIds,
        deferredIds,
        prerequisiteTaskIds,
        contractBoundaries: contractBoundaries.map((boundary) => ({ ...boundary })),
        renderedContext,
      }),
    )
    .digest('hex');

  return {
    revision,
    renderingVersion: RENDERING_VERSION,
    mandatoryIds,
    includedIds,
    deferredIds,
    prerequisiteTaskIds,
    contractBoundaries,
    renderedContext,
    renderedBytes,
    budgetBytes,
    bundleHash,
    blocked: blockedReasons.length > 0,
    blockedReasons: [...blockedReasons].toSorted((a, b) => {
      const left = `${a.code} ${a.message}`;
      const right = `${b.code} ${b.message}`;
      return left < right ? -1 : left > right ? 1 : 0;
    }),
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
    const verifiedBy = targets(index, id, 'verified_by').filter((checkId) => input.checks.includes(checkId));
    lines.push(`  verified by: ${verifiedBy.join(', ') || 'NONE'}`);
    if (acceptance.verification === 'manual') {
      lines.push('  manual criterion: no automated check can report this as verified.');
    }
  }

  // Each selected check is described once, with the acceptance criteria it
  // covers, so a check shared by several criteria stays mapped without
  // repeating its prose.
  lines.push('', '## CHECKS');
  for (const id of input.checks) {
    const check = node(id);
    if (!check) continue;
    const covers = input.acceptances.filter((acceptanceId) => targets(index, acceptanceId, 'verified_by').includes(id));
    lines.push(renderNodeHeader(check), `  ${check.description}`);
    lines.push(`  profile: ${check.details.checkProfileId || 'NONE'}`);
    lines.push(`  covers acceptance: ${covers.join(', ') || 'NONE'}`);
    lines.push(...renderSources(check));
  }
  if (input.checks.length === 0) {
    lines.push('none selected');
  } else {
    lines.push(
      'A check profile names approved harness configuration. Its description states what must be verified; it never authorizes a command and never reports a pass.',
    );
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

/**
 * An optional record together with the approved governing rules that must be
 * rendered with it. `supportIds` holds only rules not already rendered as
 * mandatory context or by an earlier unit, so a shared rule appears once.
 */
interface OptionalUnit {
  candidate: OptionalCandidate;
  supportIds: string[];
}

/**
 * Optional units, rendered in ranking order.
 *
 * Each unit carries everything needed to read and correctly apply the record:
 * header, description, why it ranked, declared paths, source references, the
 * kind-specific detail, the IDs of every governing rule, and the full text of
 * any governing rule not rendered elsewhere. A partial unit is never emitted.
 */
function renderOptional(index: GraphIndex, units: OptionalUnit[]): string {
  if (units.length === 0) return '';
  const lines = ['', '', '# OPTIONAL CONTEXT (RANKED, NOT MANDATORY)'];
  for (const { candidate, supportIds } of units) {
    const node = index.nodes.get(candidate.id);
    if (!node) continue;
    lines.push(renderNodeHeader(node), `  ${node.description}`);
    lines.push(
      `  relevance: kind=${candidate.kind} distance=${candidate.distance} score=${candidate.score}` +
        ` sharedTags=${candidate.sharedTags.join('|') || 'none'} pathRelated=${candidate.pathRelated ? 'yes' : 'no'}`,
    );
    lines.push(...renderPaths(node));
    if (node.kind === 'acceptance' && node.details.acceptanceText.length > 0) {
      lines.push(`  acceptance: ${node.details.acceptanceText}`);
      if (node.verification === 'manual') {
        lines.push('  manual criterion: no automated check can report this as verified.');
      }
    }
    if (node.kind === 'check') {
      lines.push(`  profile: ${node.details.checkProfileId || 'NONE'}`);
    }
    lines.push(...renderSources(node));
    if (candidate.governingIds.length > 0) {
      lines.push(`  governed by: ${candidate.governingIds.join(', ')}`);
    }
    for (const supportId of supportIds) {
      const rule = index.nodes.get(supportId);
      if (!rule) continue;
      lines.push(`  required rule ${renderNodeHeader(rule)}`, `    ${rule.description}`);
      if (rule.tags.includes('global')) lines.push('    [global]');
      lines.push(...renderSources(rule).map((line) => `  ${line}`));
    }
  }
  lines.push(
    'Optional records are related background rendered with the approved rules that govern them. They are not mandatory context, not task seeds, not prerequisites and not authorization to edit anything.',
  );
  return lines.join('\n');
}

/** Relevant records that did not fit, identified by readable hint only. */
function renderDeferred(candidates: OptionalCandidate[]): string {
  if (candidates.length === 0) return '';
  const lines = ['', '', '# DEFERRED RELEVANT RECORDS (NOT INCLUDED)'];
  for (const candidate of candidates) {
    lines.push(`${candidate.id} [${candidate.kind}] ${candidate.title}`);
  }
  lines.push(
    'These related records did not fit the byte budget. They are identified by ID only; no retrieval operation exists yet, so ask the human or narrow the task scope.',
  );
  return lines.join('\n');
}
