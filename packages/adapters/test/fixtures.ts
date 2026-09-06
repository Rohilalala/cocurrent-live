import type { AdapterBinding } from "../src/binding.js";

/**
 * Schema-valid controls.
 *
 * Every negative case below starts from one of these and changes exactly the field under test, so
 * a refusal cannot be caused by some unrelated invalidity. These are CONTROLLED RESPONSE FIXTURES:
 * they stand in for a server that does not yet implement define. They are not, and must not be
 * presented as, a real approved-context transaction.
 */

export const BINDING: AdapterBinding = Object.freeze({
  projectId: "proj.alpha",
  sessionId: "sess.one",
  worktreeId: "wt.alpha",
  expectedSpecRevision: 7,
});

export const OTHER_BINDING: AdapterBinding = Object.freeze({
  projectId: "proj.beta",
  sessionId: "sess.two",
  worktreeId: "wt.beta",
  expectedSpecRevision: 2,
});

export const HASH = "a".repeat(64);

export function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: "0.2.0",
    requestId: "req.1",
    projectId: BINDING.projectId,
    sessionId: BINDING.sessionId,
    args: {
      intent: {
        taskIds: ["task.ui"],
        requirementIds: ["req.email"],
        contractIds: ["ctr.email"],
        plannedPaths: ["apps/frontend/account/form.ts"],
        summary: "add the account email field and its rejection handling",
        expectedSpecRevision: 7,
        expectedIntentRevision: 0,
      },
    },
    ...overrides,
  };
}

export interface ContextOverrides {
  readonly [key: string]: unknown;
}

export function validContext(overrides: ContextOverrides = {}): Record<string, unknown> {
  return {
    projectId: BINDING.projectId,
    sessionId: BINDING.sessionId,
    specRevision: 7,
    intentRevision: 3,
    bundleHash: HASH,
    mandatoryIds: ["task.ui", "req.email", "ctr.email", "ac.email"],
    includedIds: ["task.ui", "req.email", "ctr.email", "ac.email", "cmp.ui"],
    deferredIds: ["ctr.billing"],
    blocked: false,
    reasons: [],
    renderedContext: "APPROVED CONTEXT\ncontract ctr.email revision 7\nfield contactEmailAddress",
    eventCursor: 12,
    ...overrides,
  };
}

export function validSuccess(
  dataOverrides: Record<string, unknown> = {},
  contextOverrides: ContextOverrides = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    operation: "define",
    requestId: "req.1",
    ok: true,
    revision: 41,
    data: {
      context: validContext(contextOverrides),
      canStart: true,
      intentRevision: 3,
      leaseId: "lease.abc",
      conflicts: [],
      ...dataOverrides,
    },
    error: null,
    ...envelopeOverrides,
  };
}

export function validServerRefusal(
  code = "CAPABILITY_MISSING",
  message = "define is not implemented",
): Record<string, unknown> {
  return {
    operation: "define",
    requestId: "req.1",
    ok: false,
    revision: 0,
    data: {},
    error: { code, message, retryable: false, details: ["FND-01 froze the contract only"] },
  };
}

export function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "find.scope1",
    category: "scope",
    severity: "blocking",
    summary: "another live lease overlaps apps/frontend/account",
    affectedIds: ["task.ui"],
    paths: ["apps/frontend/account/form.ts"],
    candidateId: null,
    revision: 3,
    evidenceRefs: [],
    state: "open",
    ...overrides,
  };
}

/** Records every call so a test can prove a local refusal never dialled out. */
export class RecordingTransport {
  calls: unknown[] = [];
  constructor(private readonly reply: (request: unknown) => Promise<unknown>) {}
  async send(request: unknown): Promise<unknown> {
    this.calls.push(request);
    return this.reply(request);
  }
}

export function replyWith(value: unknown): RecordingTransport {
  return new RecordingTransport(async () => value);
}

export function replyThrowing(err: unknown): RecordingTransport {
  return new RecordingTransport(async () => {
    throw err;
  });
}

export function neverReplies(): RecordingTransport {
  return new RecordingTransport(() => new Promise<unknown>(() => undefined));
}

/**
 * A transport whose replies are released by the test, in whatever order it likes. Used for
 * supersession and out-of-order cases without leaving a placeholder no-op behind.
 */
export class DeferredTransport {
  calls: unknown[] = [];
  readonly #pending: Array<(value: unknown) => void> = [];

  async send(request: unknown): Promise<unknown> {
    this.calls.push(request);
    return new Promise<unknown>((resolve) => {
      this.#pending.push(resolve);
    });
  }

  /** Release the reply for the call at `index` (0 = first call issued). */
  release(index: number, value: unknown): void {
    const resolve = this.#pending[index];
    if (resolve === undefined) throw new Error(`no pending call at index ${index}`);
    resolve(value);
  }

  get pendingCount(): number {
    return this.#pending.length;
  }
}
