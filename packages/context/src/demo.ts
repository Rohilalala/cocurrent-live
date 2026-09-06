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
  Diagnostic,
  ContextBundle,
  ContextLimits,
  GraphNode,
  Intent,
  RequirementsGraph,
} from './types.js';

/** Refusal payloads stay bounded; a malformed document can carry many defects. */
const MAX_REPORTED_DIAGNOSTICS = 10;

/** Demo refusal payload ceiling, in serialized UTF-8 bytes. */
export const MAX_REFUSAL_BYTES = 8192;

/** A path segment we are willing to echo: a schema field name or an index. */
const SAFE_SEGMENT = /^[A-Za-z][A-Za-z0-9]{0,39}$|^\d{1,6}$/;
const MAX_PATH_CHARS = 120;

/**
 * An unknown field's path carries the document's own key, so no location is
 * reported for it. Omitting an ambiguous location is preferable to recovering
 * one from an untrusted path (Coordinator 3 decision).
 */
const UNKNOWN_FIELD_LOCATION = '<location omitted>';

/**
 * Fixed text per structural code. The validator's own messages interpolate the
 * rejected value and the offending key, so they are NOT forwarded: a malformed
 * document must not be able to write arbitrary text into a demo refusal.
 */
const REASON_TEXT: Record<string, string> = {
  SHAPE_UNKNOWN_FIELD: 'an unknown field is present',
  SHAPE_MISSING_FIELD: 'a required field is missing',
  SHAPE_TYPE: 'a field has the wrong type',
  SHAPE_PATTERN: 'a field does not match its required pattern',
  SHAPE_ENUM: 'a field is outside its allowed values',
  SHAPE_SCHEMA_VERSION: 'schemaVersion must be 0.2.0',
  SHAPE_DUPLICATE_ITEM: 'an array with set semantics repeats an item',
};

/**
 * Location for diagnostics whose path is built from schema traversal only.
 *
 * NOT used for SHAPE_UNKNOWN_FIELD: there the validator appends the document's
 * own key to the path, and a key containing '/' splits into segments that look
 * exactly like schema fields — `IGNORE/PREVIOUS/INSTRUCTIONS` produced
 * `/IGNORE/PREVIOUS/<unknown-field>`, and `nodes/0/schemaVersion/Injected`
 * produced a parent path that never existed. Identifier syntax does not make a
 * segment a trusted location, so that whole path is dropped rather than parsed.
 */
function safeLocation(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return '(root)';
  const rendered = segments.map((segment) => (SAFE_SEGMENT.test(segment) ? segment : '<field>'));
  return `/${rendered.join('/')}`.slice(0, MAX_PATH_CHARS);
}

/** Turn structural diagnostics into demo reasons that reflect no input text. */
function safeReasons(diagnostics: readonly Diagnostic[]): BlockedReason[] {
  return diagnostics.slice(0, MAX_REPORTED_DIAGNOSTICS).map((diagnostic) => ({
    code: diagnostic.code,
    message:
      diagnostic.code === 'SHAPE_UNKNOWN_FIELD'
        ? `${REASON_TEXT.SHAPE_UNKNOWN_FIELD} at ${UNKNOWN_FIELD_LOCATION}`
        : `${REASON_TEXT[diagnostic.code] ?? 'the document is not a v0.2.0 requirements graph'} at ${safeLocation(diagnostic.path)}`,
    // Record IDs are echoed only when the document was well enough formed for
    // the validator to read them as IDs; structural diagnostics carry none.
    ids: [],
  }));
}

/** Drop reasons until the serialized refusal fits the demo ceiling. */
function boundedRefusal(code: DemoRefusalCode, reasons: BlockedReason[]): DemoResolution {
  const kept = [...reasons];
  while (
    kept.length > 0 &&
    Buffer.byteLength(JSON.stringify({ ok: false, code, reasons: kept }), 'utf8') > MAX_REFUSAL_BYTES
  ) {
    kept.pop();
  }
  return { ok: false, code, reasons: kept };
}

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
  if (!shape.graph) return boundedRefusal('INVALID_GRAPH', safeReasons(shape.diagnostics));

  const problem = taskProblem(input.graph, input.taskId);
  if (problem) return { ok: false, code: 'INVALID_TASK', reasons: [problem] };

  // The only Intent this bridge builds: the explicit task selection.
  const intent: Intent = { taskIds: [input.taskId] };

  let bundle: ContextBundle;
  try {
    bundle = buildContext(input.graph, input.approvedRef, intent, input.limits ?? {});
  } catch (error) {
    if (error instanceof ContextInputError) {
      // Shared boundary problems name codes and fields, never document values,
      // but they are capped and length-limited here all the same.
      return boundedRefusal(
        error.code === 'INVALID_GRAPH' ? 'INVALID_GRAPH' : 'INVALID_APPROVED_REF',
        error.problems.slice(0, MAX_REPORTED_DIAGNOSTICS).map((entry) => ({
          code: entry.code,
          message: entry.detail.slice(0, 200),
          ids: [],
        })),
      );
    }
    throw error;
  }

  if (bundle.blocked) {
    return { ok: false, code: 'CONTEXT_BLOCKED', reasons: bundle.blockedReasons, bundle };
  }
  return { ok: true, taskId: input.taskId as DemoTaskId, bundle };
}
