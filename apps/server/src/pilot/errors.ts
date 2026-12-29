import { PILOT_STATUS_BY_CODE, type PilotErrorCode } from "@cocurrent/contracts";

/**
 * Every /pilot/v1 failure is raised as this and rendered by one handler, so no
 * route can invent an envelope shape or leak an internal message by accident.
 *
 * `message` and `details` are written for a caller, never derived from an
 * exception: nothing here may carry a stack trace, a credential, a session or
 * device token, or a filesystem path.
 */
export class PilotError extends Error {
  readonly code: PilotErrorCode;
  readonly details: readonly string[];

  /** `over`: a status other than the code's own, for a client that reads only the status. */
  constructor(
    code: PilotErrorCode,
    message: string,
    details: readonly string[] = [],
    private readonly over?: 503 | 507,
  ) {
    super(message);
    this.name = "PilotError";
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return this.over ?? PILOT_STATUS_BY_CODE[this.code];
  }
}

export const invalid = (message: string, details: readonly string[] = []): PilotError =>
  new PilotError("INVALID_INPUT", message, details);

export const unauthenticated = (message = "authentication is required"): PilotError =>
  new PilotError("UNAUTHENTICATED", message);

export const forbidden = (message: string): PilotError => new PilotError("FORBIDDEN", message);

/**
 * Used for cross-project and wrong-audience reads as well as genuinely absent
 * rows. A caller who may not see a resource must not be able to tell it apart
 * from one that does not exist.
 */
export const notFound = (message = "not found"): PilotError => new PilotError("NOT_FOUND", message);

export const conflict = (message: string): PilotError => new PilotError("CONFLICT", message);

export const rateLimited = (message: string): PilotError => new PilotError("RATE_LIMITED", message);
