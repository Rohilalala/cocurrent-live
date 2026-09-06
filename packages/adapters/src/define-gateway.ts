import {
  commandFor,
  commandForMcpTool,
  describeIssues,
  validateContextBundle,
  validateOperationInput,
  validateOperationResult,
} from "@cocurrent/contracts";
import type {
  ContextBundle,
  DataDefine,
  Error as WireError,
  Finding,
  InputDefine,
  ResultDefine,
} from "@cocurrent/contracts";
import { bindingProblems, sameBinding } from "./binding.js";
import type { AdapterBinding } from "./binding.js";
import { DEFAULT_LIMITS, clip, encodedBytes, utf8Bytes } from "./limits.js";
import type { AdapterLimits } from "./limits.js";

/** The one logical operation this slice maps. Anything else is refused. */
export const DEFINE_OPERATION = "define";

/**
 * Local adapter refusal reasons.
 *
 * Deliberately prefixed and kept disjoint from the wire `Error.code` enum in
 * specs/protocol.schema.json. A caller can always tell "this adapter refused locally" from "the
 * server refused and here is its envelope": the latter arrives as `SERVER_REFUSED` carrying the
 * server's own code untouched. No wire code or field is ever invented here.
 */
export type AdapterRefusalReason =
  | "ADAPTER_UNSUPPORTED_OPERATION"
  | "ADAPTER_INVALID_INPUT"
  | "ADAPTER_BINDING_MISSING"
  | "ADAPTER_BINDING_MISMATCH"
  | "ADAPTER_TRANSPORT_UNAVAILABLE"
  | "ADAPTER_TIMEOUT"
  | "ADAPTER_SUPERSEDED"
  | "ADAPTER_INVALID_RESPONSE"
  | "ADAPTER_CORRELATION_MISMATCH"
  | "ADAPTER_REVISION_CONFLICT"
  | "ADAPTER_CONTEXT_BLOCKED"
  | "ADAPTER_CONTEXT_INCOMPLETE"
  | "ADAPTER_LEASE_MISSING"
  | "ADAPTER_BLOCKING_CONFLICT"
  | "ADAPTER_CANNOT_START"
  | "ADAPTER_OVERFLOW"
  | "SERVER_REFUSED";

export interface DefineRefused {
  readonly kind: "refused";
  readonly reason: AdapterRefusalReason;
  readonly message: string;
  readonly details: readonly string[];
  /**
   * Present only for `SERVER_REFUSED`. The server's own code, message and details, preserved
   * without rewriting or reclassifying them.
   */
  readonly serverError?: WireError;
  /** Whether a transport call was actually made. Lets tests prove local refusals never dial out. */
  readonly transportCalled: boolean;
}

export interface DefineContextReady {
  readonly kind: "context_ready";
  /** Exact rendered text as the server produced it. Never re-wrapped or shortened. */
  readonly renderedContext: string;
  /** Exact hash as received. Never recomputed from an incomplete wire object. */
  readonly bundleHash: string;
  readonly specRevision: number;
  readonly intentRevision: number;
  readonly leaseId: string;
  readonly mandatoryIds: readonly string[];
  readonly requestId: string;
  readonly binding: AdapterBinding;
  readonly conflicts: readonly Finding[];
  readonly transportCalled: true;
}

export type DefineOutcome = DefineContextReady | DefineRefused;

export interface TransportCallOptions {
  readonly signal: AbortSignal;
}

/**
 * The injected companion transport. This is the portable boundary: the gateway does not know
 * whether the other side is a Unix socket, a named pipe, an in-process server or a test double,
 * and it defines no wire framing of its own. It hands over a validated request object and receives
 * an entirely untrusted value back.
 */
export interface CompanionTransport {
  send(request: InputDefine, options: TransportCallOptions): Promise<unknown>;
}

export interface DefineGatewayOptions {
  readonly transport: CompanionTransport;
  readonly binding: AdapterBinding | null;
  /** Finite deadline. A transport that never settles must yield unavailable, never hang. */
  readonly timeoutMs?: number;
  readonly limits?: AdapterLimits;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function refuse(
  reason: AdapterRefusalReason,
  message: string,
  details: readonly string[],
  transportCalled: boolean,
  serverError?: WireError,
): DefineRefused {
  const base = {
    kind: "refused",
    reason,
    message,
    details,
    transportCalled,
  } as const;
  return serverError === undefined ? base : { ...base, serverError };
}

/** True when a finding actually blocks: severity `blocking` and still open. */
function isBlocking(finding: Finding): boolean {
  return finding.severity === "blocking" && finding.state === "open";
}

/**
 * A define gateway bound to one project/session/worktree.
 *
 * One instance is one logical caller. Each `define` call takes the next generation number; a reply
 * that arrives after a rebind, a cancellation, a newer define or the deadline belongs to an older
 * generation and is refused as superseded. Nothing is cached: a previously successful call confers
 * no authority on any later one, so a disconnect after success cannot leave stale permission
 * behind.
 */
export class DefineGateway {
  readonly #transport: CompanionTransport;
  readonly #timeoutMs: number;
  readonly #limits: AdapterLimits;
  #binding: AdapterBinding | null;
  #generation = 0;

  constructor(options: DefineGatewayOptions) {
    this.#transport = options.transport;
    this.#binding = options.binding;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#limits = options.limits ?? DEFAULT_LIMITS;
  }

  get binding(): AdapterBinding | null {
    return this.#binding;
  }

  /**
   * Replace the binding. This invalidates every in-flight request: their replies are superseded,
   * so a response computed for the previous session can never be presented under the new one.
   */
  rebind(binding: AdapterBinding | null): void {
    this.#binding = binding;
    this.#generation += 1;
  }

  /** Cancel every in-flight request without rebinding. */
  cancelInFlight(): void {
    this.#generation += 1;
  }

  /**
   * Submit an already-structured Intent as a `define` request.
   *
   * The caller (the human's native agent) resolves prose to approved ids and supplies the whole
   * `InputDefine`. This module never guesses task ids from a prompt, never fills a project,
   * session or request id from ambient state, and never coerces a supplied value.
   */
  async define(input: unknown): Promise<DefineOutcome> {
    const binding = this.#binding;

    const bindingIssues = bindingProblems(binding);
    if (bindingIssues.length > 0 || binding === null) {
      return refuse(
        "ADAPTER_BINDING_MISSING",
        "no usable binding: refusing to submit intent without an explicit project/session/worktree",
        bindingIssues.map((p) => `${p.field || "/"}: ${p.message}`),
        false,
      );
    }

    // Validate the whole Input_define, including the structured Intent, with the shared runtime
    // validator. Unknown or extra fields fail here, before any transport call.
    const inputCheck = validateOperationInput(DEFINE_OPERATION, input);
    if (!inputCheck.ok) {
      return refuse(
        "ADAPTER_INVALID_INPUT",
        "define input does not satisfy Input_define",
        describeIssues(inputCheck.issues),
        false,
      );
    }
    const request = input as InputDefine;

    // The request must address the bound project and session. Null is permitted by the generic
    // request schema for other flows; it is not acceptable for a bound define.
    if (request.projectId !== binding.projectId || request.sessionId !== binding.sessionId) {
      return refuse(
        "ADAPTER_BINDING_MISMATCH",
        "define request does not address the bound project/session",
        [
          `bound project/session: ${binding.projectId}/${binding.sessionId}`,
          `request project/session: ${String(request.projectId)}/${String(request.sessionId)}`,
        ],
        false,
      );
    }

    const generation = (this.#generation += 1);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    let raw: unknown;
    try {
      raw = await new Promise<unknown>((resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new DeadlineError());
        }, this.#timeoutMs);
        this.#transport.send(request, { signal: controller.signal }).then(resolve, reject);
      });
    } catch (err) {
      if (err instanceof DeadlineError) {
        return refuse(
          "ADAPTER_TIMEOUT",
          `the companion transport did not answer within ${this.#timeoutMs}ms`,
          ["coordination is unavailable; this is not a refusal by the server"],
          true,
        );
      }
      return refuse(
        "ADAPTER_TRANSPORT_UNAVAILABLE",
        "the companion transport failed",
        [clip(errorLabel(err), 200)],
        true,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    // A late reply must never restore permission for a request the caller has moved past.
    if (generation !== this.#generation) {
      return refuse(
        "ADAPTER_SUPERSEDED",
        "the reply arrived after a rebind, cancellation or newer define request",
        ["a superseded reply never confers permission"],
        true,
      );
    }
    if (this.#binding === null || !sameBinding(this.#binding, binding)) {
      return refuse(
        "ADAPTER_SUPERSEDED",
        "the binding changed while this request was in flight",
        ["a reply computed for a previous binding is not presentable"],
        true,
      );
    }

    return this.#interpret(raw, request, binding);
  }

  /** Validate the untrusted transport result, then decide whether it can be presented. */
  #interpret(raw: unknown, request: InputDefine, binding: AdapterBinding): DefineOutcome {
    // Validate before reading anything off it.
    const resultCheck = validateOperationResult(DEFINE_OPERATION, raw);
    if (!resultCheck.ok) {
      return refuse(
        "ADAPTER_INVALID_RESPONSE",
        "transport result does not satisfy Result_define",
        describeIssues(resultCheck.issues),
        true,
      );
    }
    const result = raw as ResultDefine;

    if (result.operation !== DEFINE_OPERATION || result.requestId !== request.requestId) {
      return refuse(
        "ADAPTER_CORRELATION_MISMATCH",
        "response does not correlate with the submitted request",
        [
          `expected operation/requestId: ${DEFINE_OPERATION}/${request.requestId}`,
          `received operation/requestId: ${clip(String(result.operation), 60)}/${clip(String(result.requestId), 120)}`,
        ],
        true,
      );
    }

    if (result.ok === false) {
      // A genuine server refusal. Preserve its code, message and details verbatim; do not
      // reclassify it as a local failure and do not add fields the wire contract does not define.
      const serverError = result.error;
      return refuse(
        "SERVER_REFUSED",
        `the server refused define with ${serverError.code}`,
        [clip(serverError.message, 400), ...serverError.details.map((d) => clip(d, 200))],
        true,
        serverError,
      );
    }

    const data: DataDefine = result.data;
    const context: ContextBundle = data.context;

    // Belt and braces: the bundle is already covered by Result_define, but the shared bundle
    // validator is the named gate for context and is cheap to run explicitly.
    const bundleCheck = validateContextBundle(context);
    if (!bundleCheck.ok) {
      return refuse(
        "ADAPTER_INVALID_RESPONSE",
        "context bundle does not satisfy ContextBundle",
        describeIssues(bundleCheck.issues),
        true,
      );
    }

    if (context.projectId !== binding.projectId || context.sessionId !== binding.sessionId) {
      return refuse(
        "ADAPTER_BINDING_MISMATCH",
        "context bundle is bound to a different project/session",
        [
          `bound: ${binding.projectId}/${binding.sessionId}`,
          `bundle: ${clip(context.projectId, 120)}/${clip(context.sessionId, 120)}`,
        ],
        true,
      );
    }

    // The envelope revision is the server's own record revision. It is NOT the intent revision,
    // and no +1 relationship is assumed between them.
    if (data.intentRevision !== context.intentRevision) {
      return refuse(
        "ADAPTER_REVISION_CONFLICT",
        "data.intentRevision and context.intentRevision disagree",
        [
          `data.intentRevision=${data.intentRevision}`,
          `context.intentRevision=${context.intentRevision}`,
        ],
        true,
      );
    }

    if (context.specRevision !== binding.expectedSpecRevision) {
      return refuse(
        "ADAPTER_REVISION_CONFLICT",
        "context was built on a different approved specification revision",
        [
          `expected specRevision=${binding.expectedSpecRevision}`,
          `context specRevision=${context.specRevision}`,
          "refresh and re-resolve intent; a stale bundle never authorises a start",
        ],
        true,
      );
    }

    if (context.blocked) {
      return refuse(
        "ADAPTER_CONTEXT_BLOCKED",
        "the server reported the context as blocked",
        context.reasons.map((r) => clip(r, 200)),
        true,
      );
    }

    const incomplete = mandatoryProblems(context);
    if (incomplete.length > 0) {
      return refuse(
        "ADAPTER_CONTEXT_INCOMPLETE",
        "mandatory context is incomplete or self-contradictory",
        incomplete,
        true,
      );
    }

    if (data.canStart !== true) {
      return refuse(
        "ADAPTER_CANNOT_START",
        "the server did not authorise a start",
        ["canStart is false; only the server decides this"],
        true,
      );
    }

    const blocking = data.conflicts.filter(isBlocking);
    if (blocking.length > 0) {
      return refuse(
        "ADAPTER_BLOCKING_CONFLICT",
        "the server reported open blocking conflicts",
        blocking.slice(0, 10).map((f) => `${f.id} (${f.category}): ${clip(f.summary, 160)}`),
        true,
      );
    }

    if (data.leaseId === null) {
      return refuse(
        "ADAPTER_LEASE_MISSING",
        "no scope lease accompanied the authorisation",
        ["a start without an applicable lease is not coordinated"],
        true,
      );
    }

    // Budgets are checked last, on content that is otherwise presentable, and overflow refuses
    // rather than shortening. Truncating here would hand back a start-authorising result built on
    // partial mandatory text.
    const renderedBytes = utf8Bytes(context.renderedContext);
    if (renderedBytes > this.#limits.maxRenderedContextBytes) {
      return refuse(
        "ADAPTER_OVERFLOW",
        "mandatory context exceeds the rendered-text budget and was refused whole",
        [
          `renderedContext=${renderedBytes} UTF-8 bytes`,
          `budget=${this.#limits.maxRenderedContextBytes}`,
          "no partial context and no start authorisation",
        ],
        true,
      );
    }

    const ready: DefineContextReady = {
      kind: "context_ready",
      renderedContext: context.renderedContext,
      bundleHash: context.bundleHash,
      specRevision: context.specRevision,
      intentRevision: context.intentRevision,
      leaseId: data.leaseId,
      mandatoryIds: context.mandatoryIds,
      requestId: request.requestId,
      binding,
      conflicts: data.conflicts,
      transportCalled: true,
    };

    const presentedBytes = encodedBytes(ready);
    if (presentedBytes > this.#limits.maxPresentationBytes) {
      return refuse(
        "ADAPTER_OVERFLOW",
        "the encoded presentation exceeds the output budget and was refused whole",
        [
          `encoded=${presentedBytes} UTF-8 bytes`,
          `budget=${this.#limits.maxPresentationBytes}`,
          "escaping can expand text well beyond its raw size",
        ],
        true,
      );
    }

    return ready;
  }
}

/**
 * Complete-mandatory-content rules. Contradictions are reported, never repaired: an adapter that
 * quietly "fixed" an included/deferred overlap would be inventing approved context.
 */
function mandatoryProblems(context: ContextBundle): string[] {
  const problems: string[] = [];
  if (context.mandatoryIds.length === 0) {
    problems.push("mandatoryIds is empty; an empty mandatory set is not a complete bundle");
  }
  if (context.renderedContext.trim() === "") {
    problems.push("renderedContext is blank");
  }
  const included = new Set(context.includedIds);
  const deferred = new Set(context.deferredIds);

  const missing = context.mandatoryIds.filter((id) => !included.has(id));
  if (missing.length > 0) {
    problems.push(`mandatory ids not included: ${missing.slice(0, 10).join(", ")}`);
  }
  const deferredMandatory = context.mandatoryIds.filter((id) => deferred.has(id));
  if (deferredMandatory.length > 0) {
    problems.push(`mandatory ids marked deferred: ${deferredMandatory.slice(0, 10).join(", ")}`);
  }
  const both = context.includedIds.filter((id) => deferred.has(id));
  if (both.length > 0) {
    problems.push(`ids both included and deferred: ${both.slice(0, 10).join(", ")}`);
  }
  return problems;
}

class DeadlineError extends Error {
  constructor() {
    super("deadline exceeded");
    this.name = "DeadlineError";
  }
}

function errorLabel(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return typeof err === "string" ? err : "non-Error thrown by transport";
}

/**
 * Resolve a catalogued MCP tool name to its logical operation, refusing anything this slice does
 * not map. Only `define` is mapped here; every other catalogued tool, and every unknown name, is
 * unsupported rather than silently routed.
 */
export function resolveDefineTool(toolName: string): { ok: true } | DefineRefused {
  const descriptor = commandForMcpTool(toolName);
  if (descriptor === undefined) {
    return refuse(
      "ADAPTER_UNSUPPORTED_OPERATION",
      `no catalogued operation is registered for tool ${clip(JSON.stringify(toolName), 120)}`,
      ["specs/commands.json is the authoritative registry"],
      false,
    );
  }
  if (descriptor.name !== DEFINE_OPERATION) {
    return refuse(
      "ADAPTER_UNSUPPORTED_OPERATION",
      `${descriptor.name} is catalogued but not mapped by this adapter slice`,
      [`only ${DEFINE_OPERATION} is implemented here`],
      false,
    );
  }
  return { ok: true };
}

/** The catalogued MCP tool name for `define`, read from the shared catalog rather than hardcoded. */
export function defineToolName(): string {
  const descriptor = commandFor(DEFINE_OPERATION);
  if (descriptor === undefined) {
    throw new Error("specs/commands.json does not catalogue a define command");
  }
  return descriptor.mcpTool;
}
