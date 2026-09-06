/**
 * Demo context bridge: one callable helper over the real `buildContext`.
 *
 * This exists so the integration owner can exercise ACTUAL approved context
 * before HTTP glue exists. It adds no policy of its own: it selects one of the
 * two fixed demo tasks, builds the existing minimal typed Intent from that
 * explicit selection, and returns the real DomainContextBundle.
 *
 * It never invents an ID, never fabricates an ApprovedSpecRef, never decides
 * canStart and never claims approval. A successful bundle means selection
 * succeeded against a server-supplied approved reference — nothing more.
 */
import { buildContext, ContextInputError } from './approved.js';
import { parseProposal } from './shape.js';
import type {
  ApprovedSpecRef,
  BlockedReason,
  ContextBundle,
  ContextLimits,
  GraphNode,
  Intent,
  RequirementsGraph,
} from './types.js';

/** Refusal payloads stay bounded; a malformed document can carry many defects. */
const MAX_REPORTED_DIAGNOSTICS = 10;

/** The two tasks the demo drives. Fixed on purpose; nothing here discovers tasks. */
export const DEMO_TASK_IDS = ['task.api', 'task.ui'] as const;
export type DemoTaskId = (typeof DEMO_TASK_IDS)[number];

export interface ResolveDemoContextInput {
  /** The approved graph the server read for `approvedRef.specRevision`. */
  readonly graph: RequirementsGraph;
  /** Server-resolved approved reference from trusted bootstrap, never graph.baseRevision. */
  readonly approvedRef: ApprovedSpecRef;
  readonly taskId: string;
  readonly limits?: ContextLimits;
}

export type DemoRefusalCode =
  | 'INVALID_TASK'
  | 'INVALID_APPROVED_REF'
  | 'INVALID_GRAPH'
  | 'CONTEXT_BLOCKED';

export type DemoResolution =
  | { readonly ok: true; readonly taskId: DemoTaskId; readonly bundle: ContextBundle }
  | {
      readonly ok: false;
      readonly code: DemoRefusalCode;
      readonly reasons: readonly BlockedReason[];
      /** Present when a bundle was produced and refused; its renderedContext is empty. */
      readonly bundle?: ContextBundle;
    };

function isDemoTaskId(value: string): value is DemoTaskId {
  return (DEMO_TASK_IDS as readonly string[]).includes(value);
}

/** Real reasons only: read from the supplied graph, never guessed. */
function taskProblem(graph: RequirementsGraph, taskId: string): BlockedReason | null {
  if (!isDemoTaskId(taskId)) {
    return {
      code: 'NOT_A_DEMO_TASK',
      message: `the demo bridge drives ${DEMO_TASK_IDS.join(' and ')}; ${taskId} is not one of them`,
      ids: [taskId],
    };
  }
  const node: GraphNode | undefined = graph.nodes.find((candidate) => candidate.id === taskId);
  if (!node) {
    return {
      code: 'UNKNOWN_TASK_ID',
      message: `${taskId} does not exist in this approved graph`,
      ids: [taskId],
    };
  }
  if (node.kind !== 'task') {
    return {
      code: 'NOT_A_TASK',
      message: `${taskId} is a ${node.kind} in this approved graph, not a task`,
      ids: [taskId],
    };
  }
  return null;
}

/**
 * Resolve approved context for one fixed demo task.
 *
 * @returns `ok: true` with the real bundle, or `ok: false` with the actual
 *   refusal reasons. A project or graph-hash mismatch returns the blocked
 *   bundle, whose `renderedContext` is empty, so no graph text escapes.
 */
export function resolveDemoContext(input: ResolveDemoContextInput): DemoResolution {
  // The CLI and the server parse arbitrary JSON, so the graph is untrusted here
  // even though the type says otherwise. Structure is checked FIRST, with the
  // package's existing structural validator rather than a second one, because
  // the task lookup below reads graph.nodes and would otherwise throw a
  // TypeError instead of returning the promised INVALID_GRAPH refusal.
  // Diagnostics are field-level and bounded; graph prose never enters them.
  const shape = parseProposal(input.graph);
  if (!shape.graph) {
    return {
      ok: false,
      code: 'INVALID_GRAPH',
      reasons: shape.diagnostics.slice(0, MAX_REPORTED_DIAGNOSTICS).map((diagnostic) => ({
        code: diagnostic.code,
        message: `${diagnostic.message} (${diagnostic.path || '(root)'})`,
        ids: diagnostic.ids,
      })),
    };
  }

  const problem = taskProblem(input.graph, input.taskId);
  if (problem) return { ok: false, code: 'INVALID_TASK', reasons: [problem] };

  // The only Intent this bridge builds: the explicit task selection.
  const intent: Intent = { taskIds: [input.taskId] };

  let bundle: ContextBundle;
  try {
    bundle = buildContext(input.graph, input.approvedRef, intent, input.limits ?? {});
  } catch (error) {
    if (error instanceof ContextInputError) {
      return {
        ok: false,
        code: error.code === 'INVALID_GRAPH' ? 'INVALID_GRAPH' : 'INVALID_APPROVED_REF',
        reasons: error.problems.map((entry) => ({
          code: entry.code,
          message: entry.detail,
          ids: [],
        })),
      };
    }
    throw error;
  }

  if (bundle.blocked) {
    return { ok: false, code: 'CONTEXT_BLOCKED', reasons: bundle.blockedReasons, bundle };
  }
  return { ok: true, taskId: input.taskId as DemoTaskId, bundle };
}
