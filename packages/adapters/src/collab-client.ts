/**
 * Client for the collaboration operations at `/pilot/v1/operations/:op`
 * (docs/mcp-collaboration/PLAN.md §8.2).
 *
 * The request is validated against the registry `Input_<op>` schema before it leaves, and the
 * answer against `Result_<op>` before anything reads it; a malformed answer is refused, never
 * coerced. Selectors are sent as null: the server resolves room and participant from the device
 * credential, and nothing here fills an identity from ambient state.
 *
 * Retries are bounded and reuse the SAME request id, so the server's request ledger answers a
 * retry of a write that already committed with the stored result instead of performing it again.
 * Only a missing answer (unreachable, timed out) is retried; any answer the server gave is final.
 */

import "@cocurrent/contracts/socket-guard";
import { randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION,
  describeIssues,
  validateOperationInput,
  validateOperationResult,
} from "@cocurrent/contracts";
import { PilotRefusal, canonicalLoopbackOrigin } from "./pilot-client.js";
import {
  PILOT_MAX_RESPONSE_BYTES,
  PILOT_REQUEST_TIMEOUT_MS,
  readCapped,
  type PilotHttpOptions,
} from "./pilot-api.js";

/** The registry operations the collaboration surface implements in M3. */
export const COLLAB_OPERATIONS: readonly string[] = Object.freeze([
  "project.inspect",
  "project.join",
  "tasks.list",
  "tasks.inspect",
  "define",
  "change",
  "context",
  "status",
  "finish",
  "message",
  "messages",
  "plan",
  "ack",
  "pause",
  "resume",
  "project.leave",
  "handoff",
  "handoff.accept",
  "contribution.withdraw",
]);

/** One more attempt after the first, at most two, for a request that got no answer. */
export const COLLAB_MAX_ATTEMPTS = 3;

export interface OperationEnvelope {
  readonly operation: string;
  readonly requestId: string;
  readonly ok: boolean;
  readonly revision: number;
  readonly data: Record<string, unknown>;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly details: readonly string[];
  } | null;
}

async function attempt(options: PilotHttpOptions, url: URL, body: string): Promise<string> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PILOT_REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    // This connector understands status' companion.captureBlocked and the capture_blocked reason,
    // its fields about the check line and the last finished check, and why that check did not pass.
    "cocurrent-features": "capture-blocked, check-turns, check-output",
  };
  if (options.credential !== undefined) headers.authorization = `Bearer ${options.credential}`;
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: controller.signal,
    });
    return await readCapped(response, PILOT_MAX_RESPONSE_BYTES);
  } catch (cause) {
    if (cause instanceof PilotRefusal) throw cause;
    throw new PilotRefusal(
      controller.signal.aborted ? "TIMEOUT" : "UNREACHABLE",
      "the Cocurrent server did not answer on the bound loopback origin",
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function callOperation(
  options: PilotHttpOptions,
  operation: string,
  args: Record<string, unknown>,
  requestId: string = `rq.${randomUUID()}`,
): Promise<OperationEnvelope> {
  if (!COLLAB_OPERATIONS.includes(operation)) {
    throw new PilotRefusal(
      "UNSUPPORTED_OPERATION",
      `${operation} is not a collaboration operation`,
    );
  }
  const request = {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    projectId: null,
    sessionId: null,
    args,
  };
  const input = validateOperationInput(operation, request);
  if (!input.ok) {
    throw new PilotRefusal(
      "INVALID_INPUT",
      "the request does not satisfy the operation input schema",
      describeIssues(input.issues),
    );
  }
  const origin = canonicalLoopbackOrigin(options.origin);
  const url = new URL(`${origin}/pilot/v1/operations/${encodeURIComponent(operation)}`);
  const body = JSON.stringify(request);

  let raw: string | undefined;
  let lastRefusal: PilotRefusal | undefined;
  for (let n = 0; n < COLLAB_MAX_ATTEMPTS && raw === undefined; n++) {
    try {
      raw = await attempt(options, url, body);
    } catch (cause) {
      if (!(cause instanceof PilotRefusal) || !["TIMEOUT", "UNREACHABLE"].includes(cause.code))
        throw cause;
      lastRefusal = cause;
    }
  }
  if (raw === undefined) throw lastRefusal as PilotRefusal;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server response was not valid JSON");
  }
  const result = validateOperationResult(operation, parsed);
  if (!result.ok) {
    throw new PilotRefusal(
      "MALFORMED_RESPONSE",
      "the server response does not satisfy the operation result schema",
      describeIssues(result.issues),
    );
  }
  const envelope = parsed as OperationEnvelope;
  if (envelope.requestId !== requestId && envelope.requestId !== "unknown") {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server answered a different request");
  }
  return envelope;
}
