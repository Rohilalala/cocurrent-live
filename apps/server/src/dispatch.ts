import type { Pool, PoolClient } from "pg";
import {
  candidateDigest,
  candidatePreImage,
  runnerJobProblems,
  type BoundaryProblem,
  type RunnerJob,
} from "@cocurrent/contracts";
import { allocateWithin, type PersistedAttempt, type AllocateAttemptResult } from "./attempts.js";

/**
 * Durable preparation of a runner dispatch.
 *
 * Persists the exact validated RunnerJob together with the attempt it was
 * allocated under and a pending-dispatch record, in ONE transaction, so that a
 * future worker executes what was prepared rather than something assembled
 * later from state that has since moved.
 *
 * THIS IS PREPARATION, NOT EXECUTION. Nothing here starts a runner, claims a
 * job, or records a result. No HTTP route is activated and no operation begins
 * answering ok:true; every route still answers CAPABILITY_MISSING.
 *
 * THE UNRESOLVED UPSTREAM PREREQUISITE. `runnerJobProblems` establishes that the
 * job is well-formed and self-consistent. It does NOT establish that its facts
 * came from approved storage. The contracts documentation for `RunnerJob` states
 * what the server is assumed to have already done: authenticated the requester,
 * confirmed project membership, resolved every `manifestHash` to a persisted
 * snapshot IN THIS PROJECT, verified each resolved manifest's own hash, and
 * confirmed each snapshot's epoch and baseline agree with the job. NONE of that
 * is implemented, and none of it is checked here. A caller can hand this
 * boundary a syntactically perfect job describing snapshots that were never
 * captured, and it will be persisted. Snapshot admission, membership resolution
 * and approval storage are separate prerequisites for a real dispatch.
 *
 * HOW THE FUTURE WORKER CONSUMES THIS. `pending_dispatches` is deliberately not
 * a state machine: there is no status column, no retry counter and no second
 * queue. A row means "prepared, never consumed". The worker will read the
 * CURRENT dispatch, take it with `SELECT ... FOR UPDATE SKIP LOCKED`, and delete
 * the row in the same transaction that records the attempt as running. That
 * worker, and any pg-boss or outbox relay, is a later slice; nothing was
 * installed for this one.
 *
 * WHAT THE DATABASE ENFORCES, AND WHAT IT DOES NOT. Be precise about these,
 * because they are easy to overstate:
 *   - `runner_jobs.attempt_id` as the primary key means one attempt cannot gain
 *     a SECOND job row. It says nothing about the first row changing.
 *   - `CHECK (job_digest = candidate_digest)` compares two digest COLUMNS. It
 *     does NOT hash the JSONB payload and cannot notice a payload edit at all.
 *   - The composite foreign key ties (attempt, project, candidate, ordinal) to
 *     the attempt row, so those four columns cannot drift apart.
 *   - Having no UPDATE method in this repository is an APPLICATION restriction,
 *     not database-enforced immutability. A direct `UPDATE runner_jobs SET job
 *     = ...` is accepted by PostgreSQL.
 * The payload-integrity check is therefore the RECOMPUTATION: every read hashes
 * the stored job with the shared `candidateDigest` and refuses a row whose
 * payload no longer hashes to the candidate it was prepared under. That is the
 * only gate that catches an in-place edit of `job`.
 *
 * READING A CURRENT DISPATCH IS NOT A LEASE. `readCurrentDispatch` answers for
 * ONE database snapshot: pending eligibility, current-attempt identity and the
 * stored job all come from a single statement, so they can never describe
 * different states. What it cannot do — and must not claim — is predict a change
 * committed after that snapshot. Before executing, the worker must re-read the dispatch and
 * the current-attempt pointer inside its claiming transaction and abandon a row
 * that is no longer current. Before applying evidence, the apply transaction
 * must re-resolve the current source and attempt and re-read each persisted
 * failure's version, exactly as the clearance decision documents. Neither of
 * those transactions exists yet.
 */

const PROJECT_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const REQUEST_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const ATTEMPT_ID = /^att\.[0-9a-f]{32}$/;

export interface PreparedDispatch {
  readonly attempt: PersistedAttempt;
  /** The validated job exactly as it was persisted. */
  readonly job: RunnerJob;
  /** candidateDigest recomputed from the stored job; equals attempt.candidateDigest. */
  readonly jobDigest: string;
  /**
   * True when this attempt was the project's current attempt at the instant this
   * row was read. Not a lease: see the module note.
   */
  readonly current: boolean;
  /**
   * True when a pending-dispatch row still existed at that same instant. Read
   * from the same statement as `current`, so the pair is always consistent.
   * A consumed dispatch reads back with `pending: false`.
   */
  readonly pending: boolean;
  readonly preparedAt: string;
}

export interface PrepareDispatchRequest {
  readonly projectId: string;
  /**
   * Internal dispatch request identity. A redelivery carries the same id and the
   * same job and returns the same attempt and dispatch. A deliberate retry is a
   * different dispatch: new request id, new attempt, new ordinal.
   */
  readonly requestId: string;
  /**
   * The SERVER-RESOLVED job. See the module note: validation here proves shape
   * and self-consistency, never provenance.
   */
  readonly job: RunnerJob;
  /**
   * Runs inside the SAME transaction, after the job and pending rows are written. A caller that
   * resolved its job from state it must re-check under its own lock (a room's selection, M4)
   * does that here; returned problems roll the whole preparation back. Not called on a replay.
   */
  readonly within?: (
    client: PoolClient,
    attempt: PersistedAttempt,
  ) => Promise<readonly BoundaryProblem[]>;
}

export type PrepareDispatchResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | {
      readonly ok: true;
      readonly dispatch: PreparedDispatch;
      /** True when an existing preparation was returned for a redelivery. */
      readonly replayed: boolean;
    };

export type ReadDispatchResult =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | { readonly ok: true; readonly dispatch: PreparedDispatch | null };

/**
 * One statement, one snapshot. `pending`, `current_attempt_id` and the stored
 * job all come from the same read, so they cannot describe different states of
 * the database.
 */
const DISPATCH_SELECT = `
  SELECT r.attempt_id, r.project_id, r.candidate_digest, r.ordinal, r.job, r.job_digest,
         r.created_at AS prepared_at,
         a.request_id, a.request_digest, a.created_at AS attempt_created_at,
         c.current_attempt_id,
         (p.attempt_id IS NOT NULL) AS pending
    FROM runner_jobs r
    JOIN attempts a               ON a.attempt_id = r.attempt_id
    JOIN project_attempt_cursor c ON c.project_id = r.project_id
    LEFT JOIN pending_dispatches p ON p.attempt_id = r.attempt_id`;

/** One prepared dispatch by attempt, current or historical. */
const SELECT_DISPATCH = `${DISPATCH_SELECT}
   WHERE r.project_id = $1 AND r.attempt_id = $2`;

/**
 * The project's current dispatch, if it is still pending.
 *
 * Both conditions are in the SAME statement as the row they qualify. An earlier
 * revision selected the pending attempt id in one query and then re-read that
 * attempt in a second: two snapshots, so a dispatch consumed between them was
 * returned as current with its pending row already gone, and a concurrent
 * pointer move could make the two reads describe different states outright.
 */
const SELECT_CURRENT_DISPATCH = `${DISPATCH_SELECT}
   WHERE r.project_id = $1
     AND p.attempt_id IS NOT NULL
     AND c.current_attempt_id = r.attempt_id`;

function rowToDispatch(
  row: Record<string, unknown>,
  problems: BoundaryProblem[],
): PreparedDispatch | null {
  const ordinalText = String(row["ordinal"]);
  const ordinal = Number(ordinalText);
  if (!Number.isSafeInteger(ordinal) || String(ordinal) !== ordinalText) {
    problems.push({
      code: "ORDINAL_OUT_OF_SAFE_RANGE",
      detail: `runner_jobs.ordinal is ${ordinalText}, which cannot be represented exactly as a JavaScript number`,
    });
    return null;
  }

  const stored: unknown = row["job"];
  const jobProblems = runnerJobProblems(stored);
  if (jobProblems.length > 0) {
    // The stored job stopped validating. Refuse rather than hand a caller a
    // shape it will assume is a RunnerJob.
    problems.push(...jobProblems.map((p) => ({ code: p.code, detail: `stored job: ${p.detail}` })));
    return null;
  }
  const job = stored as RunnerJob;

  // Recompute rather than trust the column: the point of storing the job is that
  // execution uses it, so it has to still hash to the candidate it claims.
  const recomputed = candidateDigest(job);
  if (recomputed !== String(row["candidate_digest"]) || recomputed !== String(row["job_digest"])) {
    problems.push({
      code: "JOB_IDENTITY_MISMATCH",
      detail: "the stored job no longer hashes to the candidate digest it was prepared under",
    });
    return null;
  }

  return {
    attempt: {
      attemptId: String(row["attempt_id"]),
      projectId: String(row["project_id"]),
      candidateDigest: String(row["candidate_digest"]),
      ordinal,
      requestId: String(row["request_id"]),
      requestDigest: String(row["request_digest"]),
      createdAt: new Date(String(row["attempt_created_at"])).toISOString(),
    },
    job,
    jobDigest: recomputed,
    current: String(row["current_attempt_id"]) === String(row["attempt_id"]),
    // The column exists precisely so callers do not have to issue a second read
    // to learn it. An earlier revision computed it and then discarded it.
    pending: row["pending"] === true,
    preparedAt: new Date(String(row["prepared_at"])).toISOString(),
  };
}

async function readOne(
  runner: Pool | PoolClient,
  projectId: string,
  attemptId: string,
): Promise<ReadDispatchResult> {
  const res = await runner.query<Record<string, unknown>>(SELECT_DISPATCH, [projectId, attemptId]);
  const row = res.rows[0];
  if (row === undefined) return { ok: true, dispatch: null };
  const problems: BoundaryProblem[] = [];
  const dispatch = rowToDispatch(row, problems);
  return dispatch === null ? { ok: false, problems } : { ok: true, dispatch };
}

/**
 * Shape check for a preparation request.
 *
 * Accepts `unknown`, because this boundary is crossed by data the type system
 * does not police. The job is validated with the SHARED `runnerJobProblems`; no
 * second candidate hash or job validator exists in this package.
 */
export function prepareDispatchProblems(value: unknown): BoundaryProblem[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ code: "NOT_A_DISPATCH_REQUEST", detail: "preparation request must be an object" }];
  }
  const v = value as Record<string, unknown>;
  const problems: BoundaryProblem[] = [];

  const projectId = v["projectId"];
  if (typeof projectId !== "string" || !projectId.isWellFormed() || !PROJECT_ID.test(projectId)) {
    problems.push({
      code: "BAD_PROJECT_ID",
      detail: "projectId must match the project id pattern",
    });
  }
  const requestId = v["requestId"];
  if (typeof requestId !== "string" || !requestId.isWellFormed() || !REQUEST_ID.test(requestId)) {
    problems.push({
      code: "BAD_REQUEST_ID",
      detail: "requestId must match the identifier pattern",
    });
  }

  const jobProblems = runnerJobProblems(v["job"]);
  problems.push(...jobProblems.map((p) => ({ code: p.code, detail: `job: ${p.detail}` })));

  // A job for another project must not be filed under this one, even though both
  // fields are individually valid.
  if (jobProblems.length === 0 && typeof projectId === "string") {
    const job = v["job"] as RunnerJob;
    if (job.projectId !== projectId) {
      problems.push({
        code: "JOB_PROJECT_MISMATCH",
        detail: `job.projectId is ${job.projectId} but the request is for ${projectId}`,
      });
    }
  }

  return problems;
}

/**
 * Prepare a dispatch, or return the one this request already prepared.
 *
 * Allocation, job persistence and the pending record share ONE transaction, via
 * the allocator's hook rather than a second copy of it. No committed
 * current-attempt pointer exists without its job and pending row, and no pending
 * row can reference a rolled-back allocation.
 *
 * Replay identity comes from the job itself: the allocator's request digest is
 * the canonical hash of the normalized job, which is exactly
 * `candidateDigest(job)`. So a redelivery carrying the same job replays, and the
 * same request id carrying a DIFFERENT job is refused as REQUEST_ID_REUSED
 * without needing a separate notion of "input".
 */
export async function prepareDispatch(
  pool: Pool,
  request: PrepareDispatchRequest,
): Promise<PrepareDispatchResult> {
  const shape = prepareDispatchProblems(request);
  if (shape.length > 0) return { ok: false, problems: shape };

  const { projectId, requestId, job } = request;
  const digest = candidateDigest(job);
  // The normalized job, so a redelivery that reordered participants still
  // replays instead of being read as a different input.
  const normalized: unknown = JSON.parse(candidatePreImage(job));

  let prepared: PreparedDispatch | null = null;

  const allocation: AllocateAttemptResult = await allocateWithin(
    pool,
    { projectId, requestId, candidateDigest: digest, input: normalized },
    async (client, attempt) => {
      const problems: BoundaryProblem[] = [];
      await client.query(
        `INSERT INTO runner_jobs
           (attempt_id, project_id, candidate_digest, ordinal, job, job_digest)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          attempt.attemptId,
          attempt.projectId,
          attempt.candidateDigest,
          String(attempt.ordinal),
          JSON.stringify(normalized),
          digest,
        ],
      );
      await client.query(
        "INSERT INTO pending_dispatches (attempt_id, project_id, ordinal) VALUES ($1, $2, $3)",
        [attempt.attemptId, attempt.projectId, String(attempt.ordinal)],
      );
      if (request.within !== undefined) {
        const refused = await request.within(client, attempt);
        if (refused.length > 0) return [...refused];
      }

      // Read it back through the same validation a consumer would use, inside
      // the transaction, so a row that would not survive its own reader is never
      // committed.
      const readback = await readOne(client, projectId, attempt.attemptId);
      if (!readback.ok) return readback.problems;
      if (readback.dispatch === null) {
        return [
          { code: "DISPATCH_NOT_PERSISTED", detail: "prepared dispatch could not be read back" },
        ];
      }
      prepared = readback.dispatch;
      return problems;
    },
  );

  if (!allocation.ok) return { ok: false, problems: allocation.problems };

  if (allocation.replayed) {
    // The allocator returned an existing attempt, so nothing was written and the
    // hook did not run. Read what that attempt already prepared.
    const existing = await readOne(pool, projectId, allocation.attempt.attemptId);
    if (!existing.ok) return { ok: false, problems: existing.problems };
    if (existing.dispatch === null) {
      return {
        ok: false,
        problems: [
          {
            code: "ATTEMPT_WITHOUT_DISPATCH",
            detail: `attempt ${allocation.attempt.attemptId} exists but has no prepared dispatch; it was allocated by a different caller`,
          },
        ],
      };
    }
    return { ok: true, dispatch: existing.dispatch, replayed: true };
  }

  if (prepared === null) {
    return {
      ok: false,
      problems: [{ code: "DISPATCH_NOT_PERSISTED", detail: "preparation produced no dispatch" }],
    };
  }
  return { ok: true, dispatch: prepared, replayed: false };
}

/** Read one prepared dispatch by attempt. Cross-project reads return null. */
export async function readDispatch(
  pool: Pool,
  projectId: string,
  attemptId: string,
): Promise<ReadDispatchResult> {
  const problems: BoundaryProblem[] = [];
  if (!PROJECT_ID.test(projectId)) {
    problems.push({
      code: "BAD_PROJECT_ID",
      detail: "projectId must match the project id pattern",
    });
  }
  if (!ATTEMPT_ID.test(attemptId)) {
    problems.push({
      code: "BAD_ATTEMPT_ID",
      detail: "attemptId must be a server-allocated att.<32 hex>",
    });
  }
  if (problems.length > 0) return { ok: false, problems };
  return readOne(pool, projectId, attemptId);
}

/**
 * The project's CURRENT prepared dispatch, if it is still pending.
 *
 * Currentness is derived from `project_attempt_cursor.current_attempt_id`, not
 * stored on the dispatch, so allocating a newer attempt supersedes an older
 * pending row immediately without anything having to update it. A superseded row
 * remains readable through `readDispatch` with `current: false`.
 *
 * Not a lease and not a claim. See the module note on the rechecks the worker
 * and the apply transaction still owe.
 */
export async function readCurrentDispatch(
  pool: Pool,
  projectId: string,
): Promise<ReadDispatchResult> {
  if (!PROJECT_ID.test(projectId)) {
    return {
      ok: false,
      problems: [{ code: "BAD_PROJECT_ID", detail: "projectId must match the project id pattern" }],
    };
  }
  const res = await pool.query<Record<string, unknown>>(SELECT_CURRENT_DISPATCH, [projectId]);
  const row = res.rows[0];
  if (row === undefined) return { ok: true, dispatch: null };
  const problems: BoundaryProblem[] = [];
  const dispatch = rowToDispatch(row, problems);
  return dispatch === null ? { ok: false, problems } : { ok: true, dispatch };
}
