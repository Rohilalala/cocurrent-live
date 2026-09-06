import { DefineGateway, defineToolName, resolveDefineTool } from "./define-gateway.js";
import type { CompanionTransport, DefineOutcome } from "./define-gateway.js";
import type { AdapterBinding } from "./binding.js";
import { DEFAULT_LIMITS, encodedBytes } from "./limits.js";
import type { AdapterLimits } from "./limits.js";

/**
 * The single presentation entry point a later native client wrapper calls.
 *
 * How a client wrapper consumes this:
 *
 *   1. The wrapper owns the transport and the pairing. It constructs a `CompanionTransport` for
 *      the bound worktree and an `AdapterBinding` naming project/session/worktree plus the
 *      approved spec revision the caller currently expects. Neither is derived here.
 *   2. The wrapper registers the catalogued tool name from `defineToolName()` — it does not
 *      hardcode a string — and, on invocation, passes the tool name and the caller-built
 *      `Input_define` arguments straight through to `handleDefineTool`.
 *   3. It renders `PresentationResult.text` to the model and honours `isError`. On `isError` it
 *      must not edit: a refusal is a stop, not a warning.
 *
 * What deliberately stays outside this module: MCP SDK selection, any stdio server, plugin
 * packaging and native installation. Nothing here opens a socket, defines a wire framing or
 * chooses an SDK version.
 */
export interface PresentationResult {
  readonly isError: boolean;
  readonly text: string;
  /** The structured outcome, for callers that would rather branch than parse text. */
  readonly outcome: DefineOutcome;
}

export interface DefineToolCall {
  readonly toolName: string;
  /** The caller-built `Input_define`. Untrusted here and validated by the gateway. */
  readonly input: unknown;
}

export interface DefineHandlerOptions {
  readonly transport: CompanionTransport;
  readonly binding: AdapterBinding | null;
  readonly timeoutMs?: number;
  readonly limits?: AdapterLimits;
}

export class DefineHandler {
  readonly #gateway: DefineGateway;
  readonly #limits: AdapterLimits;

  constructor(options: DefineHandlerOptions) {
    this.#gateway = new DefineGateway({
      transport: options.transport,
      binding: options.binding,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
    this.#limits = options.limits ?? DEFAULT_LIMITS;
  }

  get gateway(): DefineGateway {
    return this.#gateway;
  }

  async handle(call: DefineToolCall): Promise<PresentationResult> {
    const mapped = resolveDefineTool(call.toolName);
    if ("kind" in mapped) {
      return this.#present(mapped);
    }
    const outcome = await this.#gateway.define(call.input);
    return this.#present(outcome);
  }

  /**
   * Render an outcome. The refusal text is itself measured against the output budget, so a
   * refusal caused by overflow can never overflow in turn; if it somehow would, it collapses to a
   * fixed short line rather than being emitted oversized.
   */
  #present(outcome: DefineOutcome): PresentationResult {
    if (outcome.kind === "context_ready") {
      const text = [
        "COCURRENT CONTEXT READY",
        `specRevision: ${outcome.specRevision}`,
        `intentRevision: ${outcome.intentRevision}`,
        `bundleHash: ${outcome.bundleHash}`,
        `leaseId: ${outcome.leaseId}`,
        `mandatoryIds: ${outcome.mandatoryIds.join(", ")}`,
        "",
        outcome.renderedContext,
      ].join("\n");
      return this.#bounded(false, text, outcome);
    }

    const header =
      outcome.reason === "SERVER_REFUSED" && outcome.serverError !== undefined
        ? `COCURRENT REFUSED (server ${outcome.serverError.code})`
        : `COCURRENT REFUSED (${outcome.reason})`;
    const text = [header, outcome.message, ...outcome.details.map((d) => `  - ${d}`)].join("\n");
    return this.#bounded(true, text, outcome);
  }

  #bounded(isError: boolean, text: string, outcome: DefineOutcome): PresentationResult {
    const candidate: PresentationResult = { isError, text, outcome };
    if (encodedBytes(candidate) <= this.#limits.maxPresentationBytes) return candidate;
    return {
      isError: true,
      text: `COCURRENT REFUSED (ADAPTER_OVERFLOW)\nthe presentation exceeded ${this.#limits.maxPresentationBytes} UTF-8 bytes and was refused whole`,
      outcome: {
        kind: "refused",
        reason: "ADAPTER_OVERFLOW",
        message: "presentation exceeded the output budget",
        details: [],
        transportCalled: outcome.kind === "context_ready" ? true : outcome.transportCalled,
      },
    };
  }
}

export { defineToolName };
