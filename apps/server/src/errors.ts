import { describeIssues } from "@cocurrent/contracts";
import type { ValidationIssue } from "@cocurrent/contracts";

/** Error codes defined by specs/protocol.schema.json#/$defs/Error. */
export type ErrorCode =
  | "INVALID_INPUT"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "REVISION_CONFLICT"
  | "AMBIGUOUS_INTENT"
  | "SCOPE_CONFLICT"
  | "STALE_CONTEXT"
  | "CONFLICT"
  | "REQUEST_ID_REUSED"
  | "STALE_OWNER"
  | "HANDOFF_NOT_OPEN"
  | "CHECKPOINT_NOT_READY"
  | "CHECKPOINT_SUPERSEDED"
  | "CHECKPOINT_BLOBS_MISSING"
  | "NO_CHECKPOINT"
  | "CLAIMS_HELD"
  | "CAPABILITY_MISSING"
  | "SETUP_REQUIRED"
  | "RATE_LIMITED"
  | "OFFLINE"
  | "INTERNAL";

/**
 * HTTP status for each error code. specs/openapi.json currently documents
 * 400/401/403/409/429 per operation; 404, 501 and 503 are used here for codes
 * that have no documented status yet and are raised as a contract request in
 * coordination/reports/aditya/.
 */
const STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = Object.freeze({
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  REVISION_CONFLICT: 409,
  AMBIGUOUS_INTENT: 409,
  SCOPE_CONFLICT: 409,
  STALE_CONTEXT: 409,
  CONFLICT: 409,
  REQUEST_ID_REUSED: 409,
  STALE_OWNER: 409,
  HANDOFF_NOT_OPEN: 409,
  CHECKPOINT_NOT_READY: 409,
  CHECKPOINT_SUPERSEDED: 409,
  CHECKPOINT_BLOBS_MISSING: 409,
  NO_CHECKPOINT: 409,
  CLAIMS_HELD: 409,
  CAPABILITY_MISSING: 501,
  SETUP_REQUIRED: 503,
  RATE_LIMITED: 429,
  OFFLINE: 503,
  INTERNAL: 500,
});

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "RATE_LIMITED",
  "OFFLINE",
  "INTERNAL",
]);

export function statusForErrorCode(code: ErrorCode): number {
  return STATUS_BY_CODE[code];
}

export interface WireError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details: string[];
}

/** Failure envelope. `ok:false` always carries `data:{}` and a structured error. */
export interface ErrorEnvelope {
  readonly operation: string;
  readonly requestId: string;
  readonly ok: false;
  readonly revision: number;
  readonly data: Record<string, never>;
  readonly error: WireError;
}

const REQUEST_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

/**
 * Echo the caller's requestId only when it is a well-formed identifier; a
 * malformed body must still produce a schema-valid failure envelope.
 */
export function safeRequestId(value: unknown): string {
  return typeof value === "string" && REQUEST_ID.test(value) ? value : "unknown";
}

export function errorEnvelope(
  operation: string,
  requestId: unknown,
  code: ErrorCode,
  message: string,
  details: readonly string[] = [],
): ErrorEnvelope {
  return {
    operation,
    requestId: safeRequestId(requestId),
    ok: false,
    revision: 0,
    data: {},
    error: {
      code,
      message,
      retryable: RETRYABLE.has(code),
      details: [...new Set(details)],
    },
  };
}

export function invalidInput(
  operation: string,
  requestId: unknown,
  issues: readonly ValidationIssue[],
): ErrorEnvelope {
  return errorEnvelope(
    operation,
    requestId,
    "INVALID_INPUT",
    "request does not satisfy the operation input schema",
    describeIssues(issues),
  );
}
