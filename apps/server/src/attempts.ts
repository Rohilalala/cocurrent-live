import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { canonicalHash } from "@cocurrent/contracts";
import type { BoundaryProblem } from "@cocurrent/contracts";
import { rollback } from "./pool.js";

/**
 * Persistent server-assigned attempt ordering.
 *
 * `AttemptOrdering` in @cocurrent/contracts is a pure input: `decideFailureClearing`
 * consumes it and never asks where it came from. Until now every caller invented
 * one. This is the store that will supply it.
 *
 * WHAT IS AUTHORITATIVE HERE. The ordinal, the attempt identity, and which
 * attempt a project currently regards as current. All three come from committed
 * PostgreSQL state: the counter is a row that concurrent allocations lock, not a
 * JavaScript counter, a clock or a process-local mutex, none of which survive a
 * second server process.
 *
 * WHAT IS NOT. Nothing here resolves a spec revision, an intent, a check profile
 * or a snapshot selection; those remain upstream requirements. Nothing here
 * attests that a runner ran anything — execution provenance is a separate,
 * unimplemented concern. Allocating an attempt does not dispatch it, and this
 * module activates no HTTP route: every operation still answers
 * CAPABILITY_MISSING, and the existence of this storage must never be the reason
 * a route starts returning ok:true.
 *
 * CURRENTNESS IS A READ, NOT A WRITE GUARANTEE. `isCurrentAttempt` answers for
 * the instant it ran. It is NOT a clearance authorization: the later apply
 * transaction must re-resolve the current source and attempt and re-read each
 * persisted failure's version inside the same transaction that writes, and
 * abandon any decision whose facts moved. That transaction is not implemented
 * here.
 */

/** Largest ordinal a JavaScript number can hold exactly. Also a CHECK in 0002. */
export const MAX_ATTEMPT_ORDINAL = Number.MAX_SAFE_INTEGER;

const PROJECT_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const REQUEST_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ATTEMPT_ID = /^att\.[0-9a-f]{32}$/;

/** PostgreSQL unique_violation. */
const UNIQUE_VIOLATION = "23505";

export interface PersistedAttempt {
  readonly attemptId: string;
  readonly projectId: string;
  readonly candidateDigest: string;
  readonly ordinal: number;
  readonly requestId: string;
  readonly requestDigest: string;
  readonly createdAt: string;
}

export interface AllocateAttemptRequest {
  readonly projectId: string;
  /**
   * Internal dispatch request identity. A REDELIVERY of the same dispatch
   * carries the same id and must return the same attempt. A RETRY of the same
   * candidate is a different dispatch, carries a different id, and gets a new
   * attempt and a new ordinal.
   */
  readonly requestId: string;
  readonly candidateDigest: string;
  /**
   * The resolved allocation input, hashed canonically. Replaying a request id
   * with different content is a conflict rather than an idempotent repeat, so a
   * redelivery that quietly changed cannot inherit the original's attempt.
   */
  readonly input: unknown;
}

export type AllocateAttemptResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | {
      readonly ok: true;
      readonly attempt: PersistedAttempt;
      /** True when an existing attempt was returned for a redelivered request. */
      readonly replayed: boolean;
    };

/** Shaped exactly like the contracts `AttemptOrdering` this store will supply. */
export interface PersistedAttemptOrdering {
  readonly attemptId: string;
  readonly ordinal: number;
  readonly currentOrdinal: number;
}

export type AttemptOrderingResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | { readonly ok: true; readonly ordering: PersistedAttemptOrdering | null };

export interface AttemptRef {
  readonly projectId: string;
  readonly candidateDigest: string;
  readonly attemptId: string;
  readonly ordinal: number;
}

export type AttemptCurrencyResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | {
      readonly ok: true;
      readonly current: boolean;
      /** Why not, when it is not. Empty when it is. */
      readonly reasons: readonly BoundaryProblem[];
    };

/**
 * Server-allocated attempt identity, matching the project id character class so
 * it can appear anywhere an identifier is accepted.
 */
export function newAttemptId(): string {
  return `att.${randomBytes(16).toString("hex")}`;
}

/**
 * Read a BIGINT column without letting an out-of-range value become an
 * imprecise number.
 *
 * node-postgres returns int8 as a STRING precisely because the range exceeds
 * what a double can hold exactly. `Number("9007199254740993")` yields
 * 9007199254740992, which compares equal to its neighbour — an ordinal that
 * silently ties with another attempt is worse than an error.
 */
function safeOrdinal(raw: unknown, where: string, problems: BoundaryProblem[]): number | null {
  const text = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : null;
  if (text === null || !/^\d+$/.test(text)) {
    problems.push({ code: "BAD_ORDINAL", detail: `${where} is not a non-negative integer` });
    return null;
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || String(value) !== text) {
    problems.push({
      code: "ORDINAL_OUT_OF_SAFE_RANGE",
      detail: `${where} is ${text}, which cannot be represented exactly as a JavaScript number`,
    });
    return null;
  }
  return value;
}

function stringField(
  value: unknown,
  pattern: RegExp,
  code: string,
  detail: string,
  problems: BoundaryProblem[],
): string | null {
  if (typeof value !== "string" || !value.isWellFormed() || !pattern.test(value)) {
    problems.push({ code, detail });
    return null;
  }
  return value;
}

/**
 * Shape check for an allocation request.
 *
 * Accepts `unknown`: these fields arrive from an internal dispatcher across a
 * process boundary, and a TypeScript annotation validates nothing at runtime.
 */
export function allocateRequestProblems(value: unknown): BoundaryProblem[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ code: "NOT_AN_ALLOCATION_REQUEST", detail: "allocation request must be an object" }];
  }
  const v = value as Record<string, unknown>;
  const problems: BoundaryProblem[] = [];
  stringField(
    v["projectId"],
    PROJECT_ID,
    "BAD_PROJECT_ID",
    "projectId must match the project id pattern",
    problems,
  );
  stringField(
    v["requestId"],
    REQUEST_ID,
    "BAD_REQUEST_ID",
    "requestId must match the identifier pattern",
    problems,
  );
  stringField(
    v["candidateDigest"],
    SHA256_HEX,
    "BAD_CANDIDATE_DIGEST",
    "candidateDigest must be 64 lowercase hex characters",
    problems,
  );
  if (!Object.hasOwn(v, "input")) {
    problems.push({
      code: "MISSING_INPUT",
      detail: "input is required; it is what the request digest binds",
    });
  }
  return problems;
}

function rowToAttempt(
  row: Record<string, unknown>,
  problems: BoundaryProblem[],
): PersistedAttempt | null {
  const ordinal = safeOrdinal(row["ordinal"], "attempts.ordinal", problems);
  if (ordinal === null) return null;
  return {
    attemptId: String(row["attempt_id"]),
    projectId: String(row["project_id"]),
    candidateDigest: String(row["candidate_digest"]),
    ordinal,
    requestId: String(row["request_id"]),
    requestDigest: String(row["request_digest"]),
    createdAt: new Date(String(row["created_at"])).toISOString(),
  };
}

const SELECT_BY_REQUEST = `
  SELECT attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest, created_at
    FROM attempts
   WHERE project_id = $1 AND request_id = $2`;

async function findByRequest(
  client: PoolClient | Pool,
  projectId: string,
  requestId: string,
): Promise<Record<string, unknown> | null> {
  const res = await client.query<Record<string, unknown>>(SELECT_BY_REQUEST, [
    projectId,
    requestId,
  ]);
  return res.rows[0] ?? null;
}

function replayProblem(
  existing: Record<string, unknown>,
  requestDigest: string,
): BoundaryProblem | null {
  if (String(existing["request_digest"]) === requestDigest) return null;
  return {
    code: "REQUEST_ID_REUSED",
    detail:
      "this request id already allocated an attempt for different resolved input; a redelivery must carry identical content, and a retry needs its own request id",
  };
}

/**
 * Allocate an attempt, or return the one this dispatch already allocated.
 *
 * Everything happens in ONE transaction. The per-project cursor row is locked
 * with SELECT ... FOR UPDATE, so concurrent allocations for a project serialize
 * on the database rather than on anything in this process, and two projects
 * never block each other. The attempt row and the current-attempt pointer are
 * written together, so no committed state has an attempt without the pointer
 * that makes it current.
 *
 * Losing a race is not an error. If two redeliveries of the same request are
 * allocated at once, the loser's insert violates the (project, request) unique
 * index; it rolls back — discarding the ordinal it had reserved, which is why
 * gaps are expected and harmless — and reads back the winner's attempt.
 */
export async function allocateAttempt(
  pool: Pool,
  request: AllocateAttemptRequest,
): Promise<AllocateAttemptResult> {
  return allocateWithin(pool, request);
}

/**
 * Work performed INSIDE the allocating transaction, once the attempt row and the
 * current-attempt pointer exist but before the commit.
 *
 * This exists so a caller that must persist something atomically with the
 * allocation can do so without a second copy of the allocator. Returning
 * problems rolls the whole transaction back, so no attempt, no pointer move and
 * no dependent row survives a hook that refused.
 *
 * The hook is NOT run on a replay: a redelivered dispatch allocated nothing, so
 * there is nothing new to attach, and the caller reads back what already exists.
 */
export type AllocationHook = (
  client: PoolClient,
  attempt: PersistedAttempt,
) => Promise<readonly BoundaryProblem[]>;

/**
 * The one allocator. `allocateAttempt` is this with no hook; every other caller
 * passes one rather than reimplementing the locking and replay rules.
 */
export async function allocateWithin(
  pool: Pool,
  request: AllocateAttemptRequest,
  hook?: AllocationHook,
): Promise<AllocateAttemptResult> {
  const shape = allocateRequestProblems(request);
  if (shape.length > 0) return { ok: false, problems: shape };

  let requestDigest: string;
  try {
    requestDigest = canonicalHash(request.input);
  } catch (err) {
    return {
      ok: false,
      problems: [
        {
          code: "UNHASHABLE_INPUT",
          detail: `resolved allocation input is not canonically hashable: ${err instanceof Error ? err.message : "unknown"}`,
        },
      ],
    };
  }

  const { projectId, requestId, candidateDigest } = request;

  // Cheap pre-check outside the transaction. It is an optimisation only; the
  // authoritative replay decision is made again inside, under the lock.
  const early = await findByRequest(pool, projectId, requestId);
  if (early !== null) {
    const conflict = replayProblem(early, requestDigest);
    if (conflict !== null) return { ok: false, problems: [conflict] };
    const problems: BoundaryProblem[] = [];
    const attempt = rowToAttempt(early, problems);
    return attempt === null ? { ok: false, problems } : { ok: true, attempt, replayed: true };
  }

  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");

    // Create the counter row if this project has never allocated, so the next
    // statement has something to lock. A SELECT ... FOR UPDATE on a row that
    // does not exist locks nothing and would let two first allocations race.
    await client.query(
      "INSERT INTO project_attempt_cursor (project_id) VALUES ($1) ON CONFLICT (project_id) DO NOTHING",
      [projectId],
    );
    const locked = await client.query<Record<string, unknown>>(
      "SELECT last_ordinal FROM project_attempt_cursor WHERE project_id = $1 FOR UPDATE",
      [projectId],
    );
    const lockedRow = locked.rows[0];
    if (lockedRow === undefined) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        problems: [{ code: "PROJECT_NOT_FOUND", detail: `no cursor row for project ${projectId}` }],
      };
    }

    // Re-read under the lock: a concurrent redelivery may have committed
    // between the pre-check and here.
    const existing = await findByRequest(client, projectId, requestId);
    if (existing !== null) {
      await client.query("ROLLBACK");
      const conflict = replayProblem(existing, requestDigest);
      if (conflict !== null) return { ok: false, problems: [conflict] };
      const problems: BoundaryProblem[] = [];
      const attempt = rowToAttempt(existing, problems);
      return attempt === null ? { ok: false, problems } : { ok: true, attempt, replayed: true };
    }

    const problems: BoundaryProblem[] = [];
    const last = safeOrdinal(
      lockedRow["last_ordinal"],
      "project_attempt_cursor.last_ordinal",
      problems,
    );
    if (last === null) {
      await client.query("ROLLBACK");
      return { ok: false, problems };
    }
    if (last >= MAX_ATTEMPT_ORDINAL) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        problems: [
          {
            code: "ORDINAL_EXHAUSTED",
            detail: `project ${projectId} has reached the safe-integer ordinal ceiling`,
          },
        ],
      };
    }
    const ordinal = last + 1;
    const attemptId = newAttemptId();

    const inserted = await client.query<Record<string, unknown>>(
      `INSERT INTO attempts
         (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest, created_at`,
      [attemptId, projectId, candidateDigest, String(ordinal), requestId, requestDigest],
    );

    // Same transaction: an attempt is never committed without the pointer that
    // makes it current.
    await client.query(
      `UPDATE project_attempt_cursor
          SET last_ordinal = $2, current_attempt_id = $3, updated_at = now()
        WHERE project_id = $1`,
      [projectId, String(ordinal), attemptId],
    );

    const row = inserted.rows[0];
    if (row === undefined) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        problems: [{ code: "ALLOCATION_FAILED", detail: "insert returned no row" }],
      };
    }
    const attempt = rowToAttempt(row, problems);
    if (attempt === null) {
      await client.query("ROLLBACK");
      return { ok: false, problems };
    }

    if (hook !== undefined) {
      const hookProblems = await hook(client, attempt);
      if (hookProblems.length > 0) {
        // The attempt, the pointer move and whatever the hook wrote all go.
        await client.query("ROLLBACK");
        return { ok: false, problems: [...hookProblems] };
      }
    }

    await client.query("COMMIT");
    return { ok: true, attempt, replayed: false };
  } catch (err) {
    broken = await rollback(client);

    // A concurrent redelivery committed first. Its attempt is the answer.
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { code?: string }).code === UNIQUE_VIOLATION
    ) {
      // On the held connection, now out of its transaction: asking the pool for a second one
      // while holding this one waits forever once every connection is held this way.
      const winner = await findByRequest(
        broken === undefined ? client : pool,
        projectId,
        requestId,
      );
      if (winner !== null) {
        const conflict = replayProblem(winner, requestDigest);
        if (conflict !== null) return { ok: false, problems: [conflict] };
        const problems: BoundaryProblem[] = [];
        const attempt = rowToAttempt(winner, problems);
        return attempt === null ? { ok: false, problems } : { ok: true, attempt, replayed: true };
      }
    }
    if (typeof err === "object" && err !== null && (err as { code?: string }).code === "23503") {
      return {
        ok: false,
        problems: [{ code: "PROJECT_NOT_FOUND", detail: `project ${projectId} does not exist` }],
      };
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * The authoritative ordering for one attempt: its own ordinal, and the ordinal
 * the project currently regards as current.
 *
 * Returns `ordering: null` when the attempt is not this project's — a
 * cross-project read must not leak or borrow another project's ordering.
 */
export async function readAttemptOrdering(
  pool: Pool,
  projectId: string,
  attemptId: string,
): Promise<AttemptOrderingResult> {
  const problems: BoundaryProblem[] = [];
  stringField(
    projectId,
    PROJECT_ID,
    "BAD_PROJECT_ID",
    "projectId must match the project id pattern",
    problems,
  );
  stringField(
    attemptId,
    ATTEMPT_ID,
    "BAD_ATTEMPT_ID",
    "attemptId must be a server-allocated att.<32 hex>",
    problems,
  );
  if (problems.length > 0) return { ok: false, problems };

  const res = await pool.query<Record<string, unknown>>(
    `SELECT a.ordinal AS ordinal, c.last_ordinal AS current_ordinal
       FROM attempts a
       JOIN project_attempt_cursor c ON c.project_id = a.project_id
      WHERE a.project_id = $1 AND a.attempt_id = $2`,
    [projectId, attemptId],
  );
  const row = res.rows[0];
  if (row === undefined) return { ok: true, ordering: null };

  const ordinal = safeOrdinal(row["ordinal"], "attempts.ordinal", problems);
  const currentOrdinal = safeOrdinal(
    row["current_ordinal"],
    "project_attempt_cursor.last_ordinal",
    problems,
  );
  if (ordinal === null || currentOrdinal === null) return { ok: false, problems };

  return { ok: true, ordering: { attemptId, ordinal, currentOrdinal } };
}

/**
 * Whether this EXACT project, candidate, attempt and ordinal is still the
 * current attempt.
 *
 * All four must agree with committed state. An attempt that is real but no
 * longer current, an ordinal that does not match the stored one, or a candidate
 * digest belonging to a different attempt each yield `current: false` with a
 * reason rather than a bare boolean.
 *
 * This is a READ. It does not lock, and it is not a clearance authorization:
 * the apply transaction must re-check the current source and attempt and each
 * persisted failure's version inside the transaction that writes.
 */
export async function isCurrentAttempt(
  pool: Pool,
  ref: AttemptRef,
): Promise<AttemptCurrencyResult> {
  const problems: BoundaryProblem[] = [];
  stringField(
    ref.projectId,
    PROJECT_ID,
    "BAD_PROJECT_ID",
    "projectId must match the project id pattern",
    problems,
  );
  stringField(
    ref.attemptId,
    ATTEMPT_ID,
    "BAD_ATTEMPT_ID",
    "attemptId must be a server-allocated att.<32 hex>",
    problems,
  );
  stringField(
    ref.candidateDigest,
    SHA256_HEX,
    "BAD_CANDIDATE_DIGEST",
    "candidateDigest must be 64 lowercase hex characters",
    problems,
  );
  if (!Number.isSafeInteger(ref.ordinal) || ref.ordinal <= 0) {
    problems.push({ code: "BAD_ORDINAL", detail: "ordinal must be a positive safe integer" });
  }
  if (problems.length > 0) return { ok: false, problems };

  const res = await pool.query<Record<string, unknown>>(
    `SELECT c.current_attempt_id AS current_attempt_id,
            c.last_ordinal       AS current_ordinal,
            a.attempt_id         AS attempt_id,
            a.ordinal            AS ordinal,
            a.candidate_digest   AS candidate_digest
       FROM project_attempt_cursor c
       LEFT JOIN attempts a
         ON a.project_id = c.project_id AND a.attempt_id = $2
      WHERE c.project_id = $1`,
    [ref.projectId, ref.attemptId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return {
      ok: true,
      current: false,
      reasons: [
        { code: "PROJECT_NOT_FOUND", detail: `project ${ref.projectId} has allocated no attempts` },
      ],
    };
  }
  if (row["attempt_id"] === null || row["attempt_id"] === undefined) {
    return {
      ok: true,
      current: false,
      reasons: [
        {
          code: "ATTEMPT_NOT_FOUND",
          detail: `attempt ${ref.attemptId} does not belong to this project`,
        },
      ],
    };
  }

  const reasons: BoundaryProblem[] = [];
  const storedOrdinal = safeOrdinal(row["ordinal"], "attempts.ordinal", problems);
  const currentOrdinal = safeOrdinal(
    row["current_ordinal"],
    "project_attempt_cursor.last_ordinal",
    problems,
  );
  if (problems.length > 0) return { ok: false, problems };

  if (String(row["candidate_digest"]) !== ref.candidateDigest) {
    reasons.push({
      code: "CANDIDATE_MISMATCH",
      detail: "this attempt was allocated for a different candidate digest",
    });
  }
  if (storedOrdinal !== ref.ordinal) {
    reasons.push({
      code: "ORDINAL_MISMATCH",
      detail: `attempt ${ref.attemptId} holds ordinal ${String(storedOrdinal)}, not ${String(ref.ordinal)}`,
    });
  }
  if (String(row["current_attempt_id"]) !== ref.attemptId) {
    reasons.push({
      code: "STALE_ATTEMPT",
      detail: `attempt ${ref.attemptId} is not the current attempt; the project is at ordinal ${String(currentOrdinal)}`,
    });
  }

  return { ok: true, current: reasons.length === 0, reasons };
}
