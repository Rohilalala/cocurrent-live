/**
 * Semantic graph validation.
 *
 * Runs AFTER shape validation and answers a different question: are the
 * declared dependencies, provenance references and coverage mappings usable as
 * approved routing facts? A schema-valid document routinely fails here.
 *
 * Pure: no filesystem, network, database or native-model access. Source hashes
 * and anchors are checked against a caller-supplied manifest produced by the
 * local prepare step, never against a claim inside the proposal.
 */
import { diffGraphs, ImpactInputError, type GraphDiff } from './impact.js';
import { ACYCLIC_RELATIONS, RELATION_RULES } from './relations.js';
import { parseProposal } from './shape.js';
import type {
  Diagnostic,
  GraphEdge,
  GraphNode,
  RequirementsGraph,
  SourceManifest,
  ValidationResult,
} from './types.js';

const DETAIL_REQUIREMENTS: { kind: GraphNode['kind']; field: keyof GraphNode['details'] }[] = [
  { kind: 'contract', field: 'contractText' },
  { kind: 'check', field: 'checkProfileId' },
  { kind: 'acceptance', field: 'acceptanceText' },
];

/**
 * Diagnostics that describe approval readiness rather than graph correctness.
 * `valid` stays true when only these are present: the document's structure and
 * graph semantics hold. `approvable` is false whenever any diagnostic exists,
 * so a preview run can never be mistaken for approval readiness.
 */
const APPROVAL_ONLY_CODES = new Set([
  'BLOCKING_QUESTION',
  'EMPTY_GRAPH',
  'SOURCE_MANIFEST_REQUIRED',
  'PREVIOUS_REVISION_REQUIRED',
  'RETIRED_ID_REINSTATED',
  'ID_KIND_CHANGED',
  'SOURCE_RETARGETED',
]);

/** Repository-relative POSIX patterns only: no absolute, traversal or machine paths. */
export function isSafePath(path: string): boolean {
  if (path.length === 0) return false;
  if (path.startsWith('/')) return false;
  if (path.includes(':') || path.includes('\\') || path.includes('\u0000')) return false;
  return !path.split('/').includes('..');
}

function sortKey(diagnostic: Diagnostic): string {
  return [diagnostic.code, diagnostic.path, diagnostic.ids.join(','), diagnostic.message].join(' ');
}

function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...diagnostics].toSorted((a, b) => {
    const left = sortKey(a);
    const right = sortKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function outgoingKey(from: string, type: string): string {
  return `${from} ${type}`;
}

function error(code: string, message: string, path: string, ids: string[] = []): Diagnostic {
  return { code, severity: 'error', message, ids: [...ids].toSorted(), path };
}

/**
 * Update identity, retirement and provenance against the approved revision the
 * proposal names (docs/GRAPH-IMPORT.md steps 5-6; prompts/PM-CONVERT.md "Stable
 * identity and updates"). The proposal itself still runs every other check in
 * `validateProposal`; hashes and anchors of carried records are re-verified
 * against the new prepared manifest there.
 *
 * Deterministic checks cannot show that a kept ID still means the same thing,
 * nor that new IDs are not a wholesale re-ID: the diff makes both visible and
 * the lead decides. The three update policies the documents left open were
 * decided on 2026-09-24 (docs/mcp-collaboration/STATE.md, U1-U3, option a):
 * retirement is permanent, an ID keeps its kind, and a source ID keeps its
 * path. A proposal that breaks one is not approvable; nothing else stops.
 */
function updateDiagnostics(
  graph: RequirementsGraph,
  previous: RequirementsGraph | null,
  previousRevision: number | null,
): Diagnostic[] {
  if (previous === null) {
    return graph.baseRevision === 0
      ? []
      : [
          error(
            'PREVIOUS_REVISION_REQUIRED',
            `This proposal was authored against revision ${graph.baseRevision}; validate it against that approved graph and revision number, never as an initial proposal.`,
            '/baseRevision',
          ),
        ];
  }
  if (!parseProposal(previous).graph) {
    return [
      error(
        'INVALID_PREVIOUS',
        'The previous approved graph does not satisfy the v0.2.0 document shape, so no update can be validated against it.',
        '',
      ),
    ];
  }
  const out: Diagnostic[] = [];
  if (previousRevision === null || !Number.isSafeInteger(previousRevision) || previousRevision < 1) {
    out.push(
      error(
        'PREVIOUS_REVISION_REQUIRED',
        'An update is validated against a named approved revision: a whole number of at least 1.',
        '/baseRevision',
      ),
    );
  } else if (graph.baseRevision !== previousRevision) {
    out.push(
      error(
        'BASE_REVISION_MISMATCH',
        `The proposal was authored against revision ${graph.baseRevision}, not approved revision ${previousRevision}; rebase it through a new proposal.`,
        '/baseRevision',
      ),
    );
  }
  if (graph.projectId !== previous.projectId) {
    out.push(
      error(
        'PROJECT_MISMATCH',
        `The proposal addresses ${graph.projectId}; the approved revision belongs to ${previous.projectId}.`,
        '/projectId',
      ),
    );
    return out;
  }
  let diff: GraphDiff;
  try {
    diff = diffGraphs(previous, graph);
  } catch (cause) {
    if (!(cause instanceof ImpactInputError)) throw cause;
    out.push(error('UPDATE_NOT_COMPARABLE', cause.message, ''));
    return out;
  }
  const previousNodes = new Map(previous.nodes.map((node) => [node.id, node] as const));
  const nextNodes = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const retired = new Set(graph.retiredIds);
  const previouslyRetired = new Set(previous.retiredIds);

  const unretired = diff.removedNodeIds.filter((id) => !retired.has(id));
  if (unretired.length > 0) {
    out.push(
      error(
        'UNRETIRED_REMOVAL',
        `Records removed from the approved revision must be listed in retiredIds: ${unretired.join(', ')}.`,
        '/retiredIds',
        unretired,
      ),
    );
  }
  const unknown = graph.retiredIds.filter((id) => !previouslyRetired.has(id) && !previousNodes.has(id)).toSorted();
  if (unknown.length > 0) {
    out.push(
      error(
        'UNKNOWN_RETIREMENT',
        `A retirement must name a record of the approved revision; these were never declared there: ${unknown.join(', ')}.`,
        '/retiredIds',
        unknown,
      ),
    );
  }
  graph.edges.forEach((edge, index) => {
    if (retired.has(edge.from) || retired.has(edge.to)) {
      out.push(
        error(
          'RETIRED_ID_REFERENCED',
          `Edge ${edge.from} ${edge.type} ${edge.to} still references a retired ID; a retirement leaves no live reference.`,
          `/edges/${index}`,
          [edge.from, edge.to],
        ),
      );
    }
  });

  const reversed = previous.retiredIds.filter((id) => !retired.has(id)).toSorted();
  if (reversed.length > 0) {
    out.push(
      error(
        'RETIRED_ID_REINSTATED',
        `Retirement is permanent (U1, decided): ${reversed.join(', ')} ${reversed.length === 1 ? 'was' : 'were'} retired and must stay listed in retiredIds. A retired ID is never reused; declare the meaning again under a new ID.`,
        '/retiredIds',
        reversed,
      ),
    );
  }
  const kindChanged = [...previousNodes.values()]
    .filter((node) => nextNodes.has(node.id) && nextNodes.get(node.id)?.kind !== node.kind)
    .map((node) => node.id)
    .toSorted();
  if (kindChanged.length > 0) {
    out.push(
      error(
        'ID_KIND_CHANGED',
        `An ID keeps its kind (U2, decided): ${kindChanged.join(', ')} now ${kindChanged.length === 1 ? 'denotes' : 'denote'} a different kind of record. Retire the ID and declare the new record under a new ID.`,
        '/nodes',
        kindChanged,
      ),
    );
  }
  const previousSources = new Map(previous.sources.map((source) => [source.id, source.path] as const));
  const retargeted = graph.sources
    .filter((source) => previousSources.has(source.id) && previousSources.get(source.id) !== source.path)
    .map((source) => source.id)
    .toSorted();
  if (retargeted.length > 0) {
    out.push(
      error(
        'SOURCE_RETARGETED',
        `A source ID keeps its path (U3, decided): source ${retargeted.join(', ')} now ${retargeted.length === 1 ? 'names' : 'name'} a different path, so kept citations would point at another document without any record changing. Give the moved document a new source ID so its citations change visibly.`,
        '/sources',
        retargeted,
      ),
    );
  }
  return out;
}

/**
 * Validate an approved-candidate graph document.
 *
 * @param previous The approved graph the proposal was authored against, or null
 *   for an initial proposal (baseRevision 0). A non-null value runs update
 *   identity, retirement and provenance checks on top of every other check.
 * @param sourceManifest Prepared source facts. Without it the run is a preview:
 *   `valid` can still be true (structure and graph semantics hold) but
 *   `approvable` is false, because provenance was never checked. The proposal's
 *   own `sources` array is a claim, never a substitute for prepared facts.
 * @param previousRevision The server's revision number of `previous`. Graphs do
 *   not carry their own approved revision, so an update without it is never
 *   approvable.
 */
export function validateProposal(
  proposal: unknown,
  previous: RequirementsGraph | null = null,
  sourceManifest: SourceManifest | null = null,
  previousRevision: number | null = null,
): ValidationResult {
  const shape = parseProposal(proposal);
  if (!shape.graph) {
    return {
      valid: false,
      approvable: false,
      diagnostics: sortDiagnostics(shape.diagnostics),
      sourceVerification: 'skipped',
    };
  }
  const graph = shape.graph;
  const diagnostics: Diagnostic[] = [];

  diagnostics.push(...updateDiagnostics(graph, previous, previousRevision));

  const nodes = new Map<string, GraphNode>();
  graph.nodes.forEach((node, index) => {
    if (nodes.has(node.id)) {
      diagnostics.push(
        error('DUPLICATE_ID', `Node ID ${node.id} is declared more than once.`, `/nodes/${index}`, [node.id]),
      );
      return;
    }
    nodes.set(node.id, node);
  });
  if (nodes.size === 0) {
    diagnostics.push(error('EMPTY_GRAPH', 'An approvable graph must declare at least one node.', '/nodes'));
  }

  const sources = new Map<string, { path: string; sha256: string }>();
  graph.sources.forEach((source, index) => {
    if (sources.has(source.id)) {
      diagnostics.push(
        error('DUPLICATE_SOURCE', `Source ID ${source.id} is declared more than once.`, `/sources/${index}`, [
          source.id,
        ]),
      );
      return;
    }
    if (!isSafePath(source.path)) {
      diagnostics.push(
        error('UNSAFE_SOURCE_PATH', `Source ${source.id} declares unsafe path ${source.path}.`, `/sources/${index}/path`, [
          source.id,
        ]),
      );
    }
    sources.set(source.id, { path: source.path, sha256: source.sha256 });
  });

  graph.nodes.forEach((node, index) => {
    node.paths.forEach((path, pathIndex) => {
      if (!isSafePath(path)) {
        diagnostics.push(
          error('UNSAFE_PATH', `Node ${node.id} declares unsafe path ${path}.`, `/nodes/${index}/paths/${pathIndex}`, [
            node.id,
          ]),
        );
      }
    });
    for (const rule of DETAIL_REQUIREMENTS) {
      if (node.kind === rule.kind && node.details[rule.field].length === 0) {
        diagnostics.push(
          error(
            'MISSING_DETAIL',
            `${node.kind} ${node.id} must supply details.${rule.field}.`,
            `/nodes/${index}/details/${rule.field}`,
            [node.id],
          ),
        );
      }
    }
  });

  const outgoing = new Map<string, Set<string>>();
  const seenEdges = new Set<string>();
  graph.edges.forEach((edge, index) => {
    const path = `/edges/${index}`;
    const key = `${edge.from} ${edge.type} ${edge.to}`;
    if (seenEdges.has(key)) {
      diagnostics.push(
        error('DUPLICATE_EDGE', `Edge ${key} is declared more than once.`, path, [edge.from, edge.to]),
      );
    }
    seenEdges.add(key);
    if (edge.from === edge.to) {
      diagnostics.push(error('SELF_EDGE', `Node ${edge.from} declares a ${edge.type} edge to itself.`, path, [edge.from]));
    }
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) {
      const missing = [from ? null : edge.from, to ? null : edge.to].filter((id): id is string => id !== null);
      diagnostics.push(
        error('DANGLING_EDGE', `Edge ${key} references undeclared node(s): ${missing.join(', ')}.`, path, missing),
      );
      return;
    }
    const rule = RELATION_RULES[edge.type];
    if (!rule.from.includes(from.kind) || !rule.to.includes(to.kind)) {
      diagnostics.push(
        error(
          'EDGE_KIND',
          `Relation ${edge.type} does not allow ${from.kind} -> ${to.kind} (allowed ${rule.from.join('|')} -> ${rule.to.join('|')}).`,
          path,
          [edge.from, edge.to],
        ),
      );
      return;
    }
    const bucket = outgoing.get(outgoingKey(edge.from, edge.type)) ?? new Set<string>();
    bucket.add(edge.to);
    outgoing.set(outgoingKey(edge.from, edge.type), bucket);
  });

  const manifest = new Map((sourceManifest?.entries ?? []).map((entry) => [entry.id, entry] as const));
  const records: { record: GraphNode | GraphEdge; path: string; label: string }[] = [
    ...graph.nodes.map((node, index) => ({ record: node, path: `/nodes/${index}`, label: node.id })),
    ...graph.edges.map((edge, index) => ({
      record: edge,
      path: `/edges/${index}`,
      label: `${edge.from} ${edge.type} ${edge.to}`,
    })),
  ];
  for (const { record, path, label } of records) {
    record.sourceRefs.forEach((ref, refIndex) => {
      const separator = ref.indexOf('#');
      const sourceId = separator === -1 ? '' : ref.slice(0, separator);
      const anchor = separator === -1 ? '' : ref.slice(separator + 1);
      const refPath = `${path}/sourceRefs/${refIndex}`;
      if (sourceId.length === 0 || anchor.length === 0 || !sources.has(sourceId)) {
        diagnostics.push(
          error('SOURCE_REF', `Record ${label} cites ${ref}, which is not a declared source ID plus anchor.`, refPath),
        );
        return;
      }
      const entry = manifest.get(sourceId);
      if (entry && !entry.anchors.includes(anchor)) {
        diagnostics.push(
          error(
            'SOURCE_ANCHOR',
            `Record ${label} cites anchor ${anchor}, which the prepared source ${sourceId} does not contain.`,
            refPath,
          ),
        );
      }
    });
  }

  if (!sourceManifest) {
    diagnostics.push(
      error(
        'SOURCE_MANIFEST_REQUIRED',
        'No prepared source manifest was supplied, so the declared source hashes and anchors are unverified. Graph validation ran as a preview; approval requires prepared source facts from the local prepare step.',
        '/sources',
      ),
    );
  } else {
    for (const sourceId of [...sources.keys()].toSorted()) {
      const declared = sources.get(sourceId) as { path: string; sha256: string };
      const entry = manifest.get(sourceId);
      if (!entry) {
        diagnostics.push(
          error('SOURCE_NOT_PREPARED', `Source ${sourceId} is absent from the prepared source manifest.`, '/sources'),
        );
        continue;
      }
      if (entry.sha256 !== declared.sha256 || entry.path !== declared.path) {
        diagnostics.push(
          error(
            'SOURCE_HASH_MISMATCH',
            `Source ${sourceId} claims ${declared.path}@${declared.sha256}; the prepared manifest recorded ${entry.path}@${entry.sha256}.`,
            '/sources',
          ),
        );
      }
    }
  }

  for (const id of [...nodes.keys()].toSorted()) {
    const node = nodes.get(id) as GraphNode;
    if (node.kind === 'task') {
      for (const relation of ['implements', 'affects'] as const) {
        if (!outgoing.get(outgoingKey(node.id, relation))?.size) {
          diagnostics.push(
            error('TASK_MAPPING', `Task ${node.id} must declare at least one ${relation} edge.`, '/edges', [node.id]),
          );
        }
      }
    }
    if (
      node.kind === 'requirement' &&
      node.priority === 'must' &&
      !outgoing.get(outgoingKey(node.id, 'accepted_by'))?.size
    ) {
      diagnostics.push(
        error('MISSING_ACCEPTANCE', `Must requirement ${node.id} has no accepted_by acceptance record.`, '/edges', [
          node.id,
        ]),
      );
    }
    if (
      node.kind === 'acceptance' &&
      node.verification === 'automated' &&
      !outgoing.get(outgoingKey(node.id, 'verified_by'))?.size
    ) {
      diagnostics.push(
        error('MISSING_CHECK', `Automated acceptance ${node.id} has no verified_by check record.`, '/edges', [node.id]),
      );
    }
  }

  const providers = new Map<string, string[]>();
  const consumers = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    if (edge.type === 'provides') providers.set(edge.to, [...(providers.get(edge.to) ?? []), edge.from]);
    if (edge.type === 'consumes') consumers.set(edge.to, [...(consumers.get(edge.to) ?? []), edge.from]);
  }
  for (const contractId of [...consumers.keys()].toSorted()) {
    const consuming = [...(consumers.get(contractId) as string[])].toSorted();
    if (!providers.get(contractId)?.length) {
      diagnostics.push(
        error(
          'MISSING_PROVIDER',
          `Contract ${contractId} is consumed by ${consuming.join(', ')} but no component provides it.`,
          '/edges',
          [contractId, ...consuming],
        ),
      );
    }
  }

  // A diagnostic per back edge, each naming its whole cycle, is the square of the graph. Longer
  // cycles name their first records and count the rest.
  const listedPerCycle = 20;
  for (const relation of ACYCLIC_RELATIONS) {
    const depth = new Map<string, number>();
    const state = new Map<string, number>();
    const stack: string[] = [];
    // A loop, not recursion: a chain of a few thousand tasks overflows the call stack.
    const pending: Iterator<string>[] = [];
    const enter = (id: string): void => {
      state.set(id, 1);
      depth.set(id, stack.length);
      stack.push(id);
      pending.push([...(outgoing.get(outgoingKey(id, relation)) ?? [])].toSorted().values());
    };
    for (const root of [...nodes.keys()].toSorted()) {
      if (!state.has(root)) enter(root);
      while (pending.length > 0) {
        const step = (pending.at(-1) as Iterator<string>).next();
        if (step.done === true) {
          pending.pop();
          state.set(stack.pop() as string, 2);
          continue;
        }
        const id = step.value;
        const color = state.get(id) ?? 0;
        if (color === 0) enter(id);
        if (color !== 1) continue;
        const start = depth.get(id) as number;
        const listed = stack.slice(start, start + listedPerCycle);
        const more = stack.length - start - listed.length;
        const names = [...listed, ...(more > 0 ? [`(${more} more)`] : []), id].join(' -> ');
        diagnostics.push(error('TASK_CYCLE', `Relation ${relation} forms a cycle: ${names}.`, '/edges', [...listed, id]));
      }
    }
  }

  for (const retiredId of [...graph.retiredIds].toSorted()) {
    if (nodes.has(retiredId)) {
      diagnostics.push(
        error('LIVE_RETIRED_ID', `Retired ID ${retiredId} is still declared as a live node.`, '/retiredIds', [retiredId]),
      );
    }
  }

  for (const [label, items] of [
    ['openQuestions', graph.openQuestions],
    ['assumptions', graph.assumptions],
  ] as const) {
    items.forEach((item, index) => {
      const unknown = item.affectedIds.filter((id) => !nodes.has(id)).toSorted();
      if (unknown.length > 0) {
        diagnostics.push(
          error(
            'UNKNOWN_AFFECTED_ID',
            `${label} ${item.id} references undeclared IDs: ${unknown.join(', ')}.`,
            `/${label}/${index}/affectedIds`,
            unknown,
          ),
        );
      }
    });
  }

  const blocking = graph.openQuestions
    .filter((question) => question.blocking)
    .map((question) => question.id)
    .toSorted();
  if (blocking.length > 0) {
    diagnostics.push(
      error('BLOCKING_QUESTION', `Blocking open questions prevent approval: ${blocking.join(', ')}.`, '/openQuestions', blocking),
    );
  }

  const sorted = sortDiagnostics(diagnostics);
  const errors = sorted.filter((diagnostic) => diagnostic.severity === 'error');
  return {
    valid: errors.every((diagnostic) => APPROVAL_ONLY_CODES.has(diagnostic.code)),
    approvable: errors.length === 0,
    diagnostics: sorted,
    sourceVerification: sourceManifest ? 'verified' : 'skipped',
  };
}
