import { randomUUID } from "node:crypto";
import type {
  PilotDeclaredScope,
  PilotIntentDecision,
  PilotIntentPhase,
  PilotScopeConflict,
} from "@cocurrent/contracts";
import { PilotRefusal } from "./pilot-client.js";
import { pilotRequest, type PilotHttpOptions } from "./pilot-api.js";

/**
 * Declared work intent, client side.
 *
 * A separate module on purpose: it adds no transport of its own and changes
 * none. Origin resolution, credential handling and the request timeout all stay
 * exactly where they already are, in `pilot-client.ts` and `pilot-api.ts`, and
 * this file only composes them.
 *
 * What it sends is a DECLARATION: what this session says it means to change.
 * It reads no file, watches no directory and touches no transcript, so nothing
 * it reports can be mistaken for observed evidence of a saved change.
 */

export interface DeclareIntentInput {
  readonly sessionKey: string;
  readonly summary: string;
  readonly phase: PilotIntentPhase;
  readonly progress?: string;
  readonly scope: PilotDeclaredScope;
  readonly expectedContextRevision?: number;
  readonly expectedRevision?: number;
  /** Supply to retry safely. A fresh id is generated when absent. */
  readonly requestId?: string;
}

function assertDecision(value: unknown): PilotIntentDecision {
  const decision = value as Partial<PilotIntentDecision> | null;
  if (
    typeof decision !== "object" ||
    decision === null ||
    typeof decision.coordinatedStart !== "boolean" ||
    !Array.isArray(decision.conflicts) ||
    typeof decision.intent !== "object" ||
    decision.intent === null
  ) {
    throw new PilotRefusal(
      "MALFORMED_RESPONSE",
      "the work-intent response did not match the contract",
    );
  }
  return decision as PilotIntentDecision;
}

export async function declareWorkIntent(
  options: PilotHttpOptions,
  input: DeclareIntentInput,
): Promise<PilotIntentDecision> {
  const body: Record<string, unknown> = {
    requestId: input.requestId ?? randomUUID(),
    sessionKey: input.sessionKey,
    summary: input.summary,
    phase: input.phase,
    scope: input.scope,
  };
  /* The server rejects unknown properties, and its canonical hash refuses an
     absent optional, so an unset field is omitted rather than sent as null. */
  if (input.progress !== undefined) body.progress = input.progress;
  if (input.expectedContextRevision !== undefined) {
    body.expectedContextRevision = input.expectedContextRevision;
  }
  if (input.expectedRevision !== undefined) body.expectedRevision = input.expectedRevision;

  return assertDecision(
    await pilotRequest<unknown>(options, "POST", "/pilot/v1/work-intents", body),
  );
}

/** This session's own live claim, or null when it holds none. Used on reconnect. */
export async function readCurrentIntent(
  options: PilotHttpOptions,
  sessionKey: string,
): Promise<PilotIntentDecision | null> {
  try {
    return assertDecision(
      await pilotRequest<unknown>(
        options,
        "GET",
        `/pilot/v1/work-intents/current?sessionKey=${encodeURIComponent(sessionKey)}`,
      ),
    );
  } catch (cause) {
    if (cause instanceof PilotRefusal && cause.code === "NOT_FOUND") return null;
    throw cause;
  }
}

/**
 * Render the coordination answer for a human or an agent to read.
 *
 * Says what overlaps, with whom and how fresh their claim is. It never says an
 * edit is forbidden, because nothing here can prevent one: an unresolved
 * overlap means the work is not coordinated, not that it is blocked.
 */
export function renderIntentDecision(decision: PilotIntentDecision): string {
  const lines = [
    `intent:          ${decision.intent.intentId} (revision ${String(decision.intent.revision)})`,
    `phase:           ${decision.intent.phase}`,
    `lease:           ${decision.intent.leaseState}, expires ${decision.intent.leaseExpiresAt}`,
    `contextRevision: ${String(decision.contextRevision)}`,
    `coordinated:     ${decision.coordinatedStart ? "yes" : "NO"} (scope ${decision.scopeEligibility})`,
  ];
  for (const reason of decision.reasons) lines.push(`  - ${reason.code}: ${reason.detail}`);
  if (decision.conflicts.length === 0) {
    lines.push("", "No other live claim overlaps this scope.");
    return lines.join("\n");
  }
  lines.push("", `${String(decision.conflicts.length)} overlapping claim(s):`);
  for (const conflict of decision.conflicts) lines.push(`  ${describeConflict(conflict)}`);
  lines.push(
    "",
    "An overlap is a coordination risk, not a proven Git conflict, and a stale lease means the",
    "other claim was not refreshed — never that the other session stopped editing.",
  );
  return lines.join("\n");
}

function describeConflict(conflict: PilotScopeConflict): string {
  return [
    `[${conflict.severity}] ${conflict.kind} ${conflict.value}`,
    `— ${conflict.withUsername} (${conflict.withTaskRole}), session ${conflict.withSessionKey},`,
    `task "${conflict.withSummary}", phase ${conflict.withPhase}, lease ${conflict.withLeaseState}:`,
    conflict.detail,
  ].join(" ");
}
