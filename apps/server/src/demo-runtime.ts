import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import {
  assertCanonicalManifest,
  candidateDigest,
  manifestHash,
  validateSnapshot,
  type BoundaryProblem,
  type RunnerJob,
  type RunnerJobParticipant,
} from "@cocurrent/contracts";
import { readAttemptOrdering } from "./attempts.js";
import { prepareDispatch, readCurrentDispatch, readDispatch } from "./dispatch.js";

/**
 * Demo runtime: admitted snapshots -> shared candidate identity -> prepared
 * dispatch -> real runner invocation -> stored result -> loopback status.
 *
 * TRUSTED LOCAL BOOTSTRAP ONLY. One project, a fixed approved graph/ref/profile
 * and two session bindings are supplied at construction. That is a deliberate
 * local shortcut, NOT public onboarding: there is no membership resolution, no
 * approval UX and no general auth here, and none of this may be reused as one.
 *
 * EVERY EXTERNAL CAPABILITY IS INJECTED, so no peer source is edited. A missing
 * callback is an explicit refusal — `setup_required` for execution, a typed
 * capability refusal for context — never a stub that fabricates success.
 */

/* -------------------------------------------------------------------------- */
/* Injected capabilities                                                       */
/* -------------------------------------------------------------------------- */

export interface DemoSnapshotInput {
  readonly manifest: Record<string, unknown>;
  readonly blobsDir: string;
}

/** C2 runner. Returns trusted process facts, never candidate-written files. */
export type RunDemoCandidate = (input: {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly snapshots: readonly DemoSnapshotInput[];
  readonly profile: unknown;
}) => Promise<DemoRunnerResult>;

export interface DemoCheckOutcome {
  readonly checkId: string;
  readonly result: "passed" | "failed" | "not_run";
  readonly exitCode: number | null;
  readonly termination?: { readonly kind: string; readonly detail: string };
}

export interface DemoRunnerResult {
  readonly candidateDigest: string;
  readonly attemptId: string;
  readonly status: string;
  readonly checks: readonly DemoCheckOutcome[];
  readonly logs?: unknown;
  readonly setupReason?: string;
}

/** Aayush context helper. Absent means an explicit capability refusal. */
export type ResolveDemoContext = (input: {
  readonly graph: unknown;
  readonly approvedRef: unknown;
  readonly taskId: string;
}) => Promise<Record<string, unknown>>;

/** Priyanshu projection. Pure; this module stores and gates the result. */
export type ProjectDemoStatus = (input: {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly sourcePosition: DemoSourcePosition;
  readonly result: DemoRunnerResult;
  readonly currentIdentity: { readonly candidateDigest: string; readonly attemptId: string };
  readonly previousStatus?: unknown;
}) => Record<string, unknown>;

export interface DemoBinding {
  readonly sessionId: string;
  readonly taskId: string;
}

export interface DemoApproved {
  readonly graph: unknown;
  readonly approvedRef: unknown;
  readonly profile: unknown;
  readonly checkProfileDigest: string;
  readonly runnerImageDigest: string;
  readonly imageIdentityKind: "registry-manifest" | "registry-index" | "local-config";
  readonly policyVersion: string;
}

export interface DemoRuntimeOptions {
  readonly pool: Pool;
  readonly projectId: string;
  readonly epochId: string;
  readonly baseCommit: string;
  readonly specRevision: number;
  /** Exactly the participants a candidate requires. Both must have captured. */
  readonly bindings: readonly DemoBinding[];
  readonly approved: DemoApproved;
  // Explicitly `| undefined`: the workspace uses exactOptionalPropertyTypes, and
  // a loader that resolved nothing passes undefined rather than omitting the key.
  readonly runDemoCandidate?: RunDemoCandidate | undefined;
  readonly resolveDemoContext?: ResolveDemoContext | undefined;
  readonly projectDemoStatus?: ProjectDemoStatus | undefined;
}

export interface DemoSourcePosition {
  readonly specRevision: number;
  readonly sequences: Readonly<Record<string, number>>;
}

/* -------------------------------------------------------------------------- */

export type DemoResult<T> =
  | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
  | ({ readonly ok: true } & T);

const SESSION_ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

function problem(code: string, detail: string): BoundaryProblem {
  return { code, detail };
}

/** sha256 of a file, streamed so a large blob is not held in memory. */
async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", resolve);
  });
  return hash.digest("hex");
}

/**
 * Every upsert in the manifest must have its bytes staged at
 * `blobsDir/<sha256>`, and those bytes must actually hash to that name.
 *
 * A deletion carries `sha256: null` and has no blob by definition.
 */
async function verifyBlobs(
  manifest: {
    files: ReadonlyArray<{ path: string; operation: string; sha256: string | null; size: number }>;
  },
  blobsDir: string,
): Promise<BoundaryProblem[]> {
  const problems: BoundaryProblem[] = [];
  for (const file of manifest.files) {
    if (file.operation === "delete") continue;
    if (typeof file.sha256 !== "string") {
      problems.push(problem("BLOB_DIGEST_MISSING", `${file.path} declares no sha256`));
      continue;
    }
    const blobPath = join(blobsDir, file.sha256);
    try {
      const info = await stat(blobPath);
      if (!info.isFile()) {
        problems.push(problem("BLOB_MISSING", `${file.path}: ${file.sha256} is not a file`));
        continue;
      }
      if (info.size !== file.size) {
        problems.push(
          problem(
            "BLOB_SIZE_MISMATCH",
            `${file.path}: manifest says ${String(file.size)} bytes, blob is ${String(info.size)}`,
          ),
        );
        continue;
      }
    } catch {
      problems.push(problem("BLOB_MISSING", `${file.path}: no staged bytes for ${file.sha256}`));
      continue;
    }
    const actual = await hashFile(blobPath);
    if (actual !== file.sha256) {
      problems.push(
        problem("BLOB_DIGEST_MISMATCH", `${file.path}: staged bytes hash to ${actual}`),
      );
    }
  }
  return problems;
}

/**
 * Composes the pieces into a runnable demo.
 *
 * Everything that touches identity goes through the shared helpers:
 * `manifestHash`/`assertCanonicalManifest` for admission, `candidateDigest` via
 * `prepareDispatch` for the candidate, and the server-assigned ordinal for
 * ordering. No clock-based freshness exists anywhere in this file.
 */
export class DemoRuntime {
  readonly events = new EventEmitter();
  private readonly options: DemoRuntimeOptions;
  /** One job at a time. */
  private running: Promise<unknown> | null = null;

  constructor(options: DemoRuntimeOptions) {
    this.options = options;
  }

  private get sessionIds(): string[] {
    return this.options.bindings.map((b) => b.sessionId);
  }

  /* ---------------------------------------------------------------------- */
  /* Snapshot admission                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * The next sequence this session may use. Server-owned and monotonic: the
   * companion asks for it rather than choosing one, so two captures cannot
   * claim the same position.
   */
  async nextSequence(sessionId: string): Promise<number> {
    const res = await this.options.pool.query<{ next: string }>(
      `SELECT COALESCE(MAX(sequence), 0) + 1 AS next
         FROM session_snapshots WHERE project_id = $1 AND session_id = $2`,
      [this.options.projectId, sessionId],
    );
    return Number(res.rows[0]?.next ?? "1");
  }

  /**
   * Admit one full captured snapshot.
   *
   * Validates the manifest against the shared schema, re-derives its hash,
   * and checks project/epoch/baseline/spec/session identity plus monotonic
   * sequence. A capture that fails any of these is refused, not stored.
   */
  async ingestSnapshot(
    input: DemoSnapshotInput,
  ): Promise<DemoResult<{ readonly sequence: number; readonly manifestHash: string }>> {
    const { manifest, blobsDir } = input;
    const problems: BoundaryProblem[] = [];

    const schema = validateSnapshot(manifest);
    if (!schema.ok) {
      return {
        ok: false,
        problems: schema.issues.map((i) =>
          problem("SNAPSHOT_SCHEMA_INVALID", `${i.path}: ${i.message}`),
        ),
      };
    }
    const m = manifest as unknown as {
      projectId: string;
      sessionId: string;
      epochId: string;
      baseCommit: string;
      sequence: number;
      specRevision: number;
      intentRevision: number;
      manifestHash?: string;
    };

    try {
      assertCanonicalManifest(manifest as never);
    } catch (err) {
      return {
        ok: false,
        problems: [
          problem("SNAPSHOT_NOT_CANONICAL", err instanceof Error ? err.message : "invalid"),
        ],
      };
    }

    // Re-derive rather than trust a supplied manifestHash.
    const derived = manifestHash(manifest as never);
    if (typeof m.manifestHash === "string" && m.manifestHash !== derived) {
      problems.push(
        problem("MANIFEST_HASH_MISMATCH", "the supplied manifestHash is not this manifest's hash"),
      );
    }

    if (m.projectId !== this.options.projectId) {
      problems.push(problem("PROJECT_MISMATCH", `snapshot is for project ${m.projectId}`));
    }
    if (!this.sessionIds.includes(m.sessionId)) {
      problems.push(problem("SESSION_NOT_BOUND", `${m.sessionId} is not a demo participant`));
    }
    if (!SESSION_ID.test(m.sessionId)) {
      problems.push(problem("BAD_SESSION_ID", "sessionId must match the identifier pattern"));
    }
    if (m.epochId !== this.options.epochId) {
      problems.push(
        problem("EPOCH_MISMATCH", `snapshot epoch ${m.epochId} is not ${this.options.epochId}`),
      );
    }
    if (m.baseCommit !== this.options.baseCommit) {
      problems.push(problem("BASELINE_MISMATCH", "snapshot baseline is not the demo baseline B"));
    }
    if (m.specRevision !== this.options.specRevision) {
      problems.push(
        problem(
          "SPEC_REVISION_MISMATCH",
          `snapshot spec revision ${String(m.specRevision)} is not the approved one`,
        ),
      );
    }
    if (typeof blobsDir !== "string" || blobsDir.length === 0) {
      problems.push(
        problem("MISSING_BLOBS_DIR", "matching blob bytes must be staged before admission"),
      );
    }
    if (problems.length > 0) return { ok: false, problems };

    // The manifest declares bytes; admission has to see them. A manifest whose
    // blobs are missing or do not hash to their declared sha256 describes source
    // that cannot be assembled, and admitting it would let a candidate claim to
    // verify content nobody holds.
    const blobProblems = await verifyBlobs(manifest as never, blobsDir);
    if (blobProblems.length > 0) return { ok: false, problems: blobProblems };

    const latest = await this.latestSequence(m.sessionId);
    if (!Number.isSafeInteger(m.sequence) || m.sequence <= 0) {
      return {
        ok: false,
        problems: [problem("BAD_SEQUENCE", "sequence must be a positive safe integer")],
      };
    }
    if (m.sequence <= latest) {
      return {
        ok: false,
        problems: [
          problem(
            "SEQUENCE_NOT_MONOTONIC",
            `sequence ${String(m.sequence)} is not ahead of the admitted ${String(latest)}`,
          ),
        ],
      };
    }

    try {
      await this.options.pool.query(
        `INSERT INTO session_snapshots
           (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
            spec_revision, intent_revision, manifest, blobs_dir)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [
          this.options.projectId,
          m.sessionId,
          String(m.sequence),
          derived,
          m.epochId,
          m.baseCommit,
          m.specRevision,
          m.intentRevision,
          JSON.stringify(manifest),
          blobsDir,
        ],
      );
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as { code?: string }).code === "23505") {
        return {
          ok: false,
          problems: [
            problem("SNAPSHOT_ALREADY_ADMITTED", "this session already admitted this manifest"),
          ],
        };
      }
      throw err;
    }

    // New source makes any current verification stale immediately.
    this.events.emit("snapshot", {
      sessionId: m.sessionId,
      sequence: m.sequence,
      manifestHash: derived,
    });
    return { ok: true, sequence: m.sequence, manifestHash: derived };
  }

  private async latestSequence(sessionId: string): Promise<number> {
    const res = await this.options.pool.query<{ seq: string | null }>(
      `SELECT MAX(sequence)::text AS seq FROM session_snapshots WHERE project_id = $1 AND session_id = $2`,
      [this.options.projectId, sessionId],
    );
    const raw = res.rows[0]?.seq ?? null;
    return raw === null ? 0 : Number(raw);
  }

  /** The latest admitted snapshot for each bound session, or null when incomplete. */
  async latestSelection(): Promise<
    | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
    | {
        readonly ok: true;
        readonly rows: ReadonlyArray<{
          sessionId: string;
          sequence: number;
          manifestHash: string;
          manifest: Record<string, unknown>;
          blobsDir: string;
        }>;
      }
  > {
    const res = await this.options.pool.query<Record<string, unknown>>(
      `SELECT DISTINCT ON (session_id)
              session_id, sequence, manifest_hash, manifest, blobs_dir
         FROM session_snapshots
        WHERE project_id = $1 AND session_id = ANY($2)
        ORDER BY session_id, sequence DESC`,
      [this.options.projectId, this.sessionIds],
    );
    const rows = res.rows.map((r) => ({
      sessionId: String(r["session_id"]),
      sequence: Number(String(r["sequence"])),
      manifestHash: String(r["manifest_hash"]),
      manifest: r["manifest"] as Record<string, unknown>,
      blobsDir: String(r["blobs_dir"]),
    }));

    // BOTH designated participants are required. A one-participant candidate
    // would verify a different thing while looking complete.
    const missing = this.sessionIds.filter((s) => !rows.some((r) => r.sessionId === s));
    if (missing.length > 0) {
      return {
        ok: false,
        problems: [
          problem("PARTICIPANTS_INCOMPLETE", `no admitted snapshot yet for: ${missing.join(", ")}`),
        ],
      };
    }
    return { ok: true, rows };
  }

  /** Source position from admitted sequences. Not a clock. */
  async sourcePosition(): Promise<DemoSourcePosition> {
    const selection = await this.latestSelection();
    const sequences: Record<string, number> = {};
    if (selection.ok) for (const r of selection.rows) sequences[r.sessionId] = r.sequence;
    return { specRevision: this.options.specRevision, sequences };
  }

  /* ---------------------------------------------------------------------- */
  /* Candidate preparation                                                   */
  /* ---------------------------------------------------------------------- */

  /** The shared RunnerJob for the latest admitted selection. */
  async buildJob(): Promise<DemoResult<{ readonly job: RunnerJob }>> {
    const selection = await this.latestSelection();
    if (!selection.ok) return { ok: false, problems: selection.problems };

    const participants: RunnerJobParticipant[] = selection.rows.map((r) => ({
      sessionId: r.sessionId,
      manifestHash: r.manifestHash,
      sequence: r.sequence,
    }));

    const job: RunnerJob = {
      projectId: this.options.projectId,
      epochId: this.options.epochId,
      baseCommit: this.options.baseCommit,
      specRevision: this.options.specRevision,
      participants,
      checkProfileDigest: this.options.approved.checkProfileDigest,
      runnerImageDigest: this.options.approved.runnerImageDigest,
      imageIdentityKind: this.options.approved.imageIdentityKind,
      policyVersion: this.options.approved.policyVersion,
    };
    return { ok: true, job };
  }

  /**
   * Prepare the candidate for the current source, if it is not already prepared.
   *
   * Only the LATEST candidate is retained as pending: the request id is derived
   * from the candidate digest, so re-preparing the same source replays instead
   * of allocating, and new source produces a new request id and a new attempt
   * that supersedes the old one.
   */
  async prepareCurrent(): Promise<
    DemoResult<{ readonly attemptId: string; readonly ordinal: number; readonly replayed: boolean }>
  > {
    const built = await this.buildJob();
    if (!built.ok) return { ok: false, problems: built.problems };
    const digest = candidateDigest(built.job);

    const prepared = await prepareDispatch(this.options.pool, {
      projectId: this.options.projectId,
      requestId: `demo.${digest.slice(0, 32)}`,
      job: built.job,
    });
    if (!prepared.ok) return { ok: false, problems: prepared.problems };

    this.events.emit("candidate", {
      attemptId: prepared.dispatch.attempt.attemptId,
      candidateDigest: prepared.dispatch.attempt.candidateDigest,
      ordinal: prepared.dispatch.attempt.ordinal,
    });
    return {
      ok: true,
      attemptId: prepared.dispatch.attempt.attemptId,
      ordinal: prepared.dispatch.attempt.ordinal,
      replayed: prepared.replayed,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Execution                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Run the current pending candidate, once, and store its actual result.
   *
   * One job at a time: a second call while one is in flight joins the first
   * rather than starting a competing run.
   */
  async runCurrent(): Promise<DemoResult<{ readonly attemptId: string; readonly status: string }>> {
    if (this.running !== null) {
      await this.running.catch(() => undefined);
    }
    const run = this.runCurrentOnce();
    this.running = run;
    try {
      return await run;
    } finally {
      this.running = null;
    }
  }

  private async runCurrentOnce(): Promise<
    DemoResult<{ readonly attemptId: string; readonly status: string }>
  > {
    const runner = this.options.runDemoCandidate;
    if (runner === undefined) {
      // No stub. An absent runner is an explicit setup gap.
      return {
        ok: false,
        problems: [
          problem(
            "SETUP_REQUIRED",
            "runDemoCandidate is not wired; no execution capability is available",
          ),
        ],
      };
    }

    const current = await readCurrentDispatch(this.options.pool, this.options.projectId);
    if (!current.ok) return { ok: false, problems: current.problems };
    if (current.dispatch === null) {
      return {
        ok: false,
        problems: [problem("NO_CURRENT_DISPATCH", "nothing is prepared and pending")],
      };
    }

    const selection = await this.latestSelection();
    if (!selection.ok) return { ok: false, problems: selection.problems };

    const { attempt, job } = current.dispatch;
    this.events.emit("running", { attemptId: attempt.attemptId, ordinal: attempt.ordinal });

    const result = await runner({
      job,
      attemptId: attempt.attemptId,
      snapshots: selection.rows.map((r) => ({ manifest: r.manifest, blobsDir: r.blobsDir })),
      profile: this.options.approved.profile,
    });

    const stored = await this.recordResult(result);
    if (!stored.ok) return { ok: false, problems: stored.problems };
    return { ok: true, attemptId: attempt.attemptId, status: result.status };
  }

  /**
   * Store an actual runner result against the attempt it was dispatched under.
   *
   * A result whose candidate or attempt does not match the dispatch is refused
   * outright. A result for an attempt that has since been superseded IS stored —
   * historically — because discarding it would lose real evidence, but it can
   * never become current status: `readStatus` reads the current attempt.
   */
  async recordResult(
    result: DemoRunnerResult,
  ): Promise<DemoResult<{ readonly historical: boolean }>> {
    if (typeof result !== "object" || result === null) {
      return { ok: false, problems: [problem("NOT_A_RESULT", "runner result must be an object")] };
    }
    const dispatch = await readDispatch(
      this.options.pool,
      this.options.projectId,
      result.attemptId,
    );
    if (!dispatch.ok) return { ok: false, problems: dispatch.problems };
    if (dispatch.dispatch === null) {
      return {
        ok: false,
        problems: [
          problem("UNKNOWN_ATTEMPT", `no prepared dispatch for attempt ${result.attemptId}`),
        ],
      };
    }
    if (dispatch.dispatch.attempt.candidateDigest !== result.candidateDigest) {
      return {
        ok: false,
        problems: [
          problem(
            "RESULT_CANDIDATE_MISMATCH",
            "the result does not describe the candidate this attempt was dispatched for",
          ),
        ],
      };
    }

    const ordering = await readAttemptOrdering(
      this.options.pool,
      this.options.projectId,
      result.attemptId,
    );
    const historical =
      ordering.ok && ordering.ordering !== null
        ? ordering.ordering.ordinal !== ordering.ordering.currentOrdinal
        : true;

    let projection: Record<string, unknown> | null = null;
    const project = this.options.projectDemoStatus;
    if (project !== undefined) {
      projection = project({
        job: dispatch.dispatch.job,
        attemptId: result.attemptId,
        ordinal: dispatch.dispatch.attempt.ordinal,
        sourcePosition: await this.sourcePosition(),
        result,
        currentIdentity: {
          candidateDigest: dispatch.dispatch.attempt.candidateDigest,
          attemptId: result.attemptId,
        },
      });
    }

    await this.options.pool.query(
      `INSERT INTO attempt_results
         (attempt_id, project_id, candidate_digest, ordinal, status, result, projection)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)
       ON CONFLICT (attempt_id) DO NOTHING`,
      [
        result.attemptId,
        this.options.projectId,
        result.candidateDigest,
        String(dispatch.dispatch.attempt.ordinal),
        result.status,
        JSON.stringify(result),
        projection === null ? null : JSON.stringify(projection),
      ],
    );

    this.events.emit("result", {
      attemptId: result.attemptId,
      status: result.status,
      historical,
    });
    return { ok: true, historical };
  }

  /* ---------------------------------------------------------------------- */
  /* Loopback reads                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Current status: candidate/attempt identity, source position, checks and the
   * mapped projection, plus whether newer source has already made it stale.
   */
  async readStatus(
    sessionId?: string,
  ): Promise<DemoResult<{ readonly status: Record<string, unknown> }>> {
    if (sessionId !== undefined && !this.sessionIds.includes(sessionId)) {
      return {
        ok: false,
        problems: [problem("SESSION_NOT_BOUND", `${sessionId} is not a demo participant`)],
      };
    }

    const position = await this.sourcePosition();
    const current = await readCurrentDispatch(this.options.pool, this.options.projectId);
    if (!current.ok) return { ok: false, problems: current.problems };

    if (current.dispatch === null) {
      const selection = await this.latestSelection();
      return {
        ok: true,
        status: {
          projectId: this.options.projectId,
          sessionId: sessionId ?? null,
          sourcePosition: position,
          candidate: null,
          attempt: null,
          state: selection.ok ? "no_current_candidate" : "awaiting_participants",
          problems: selection.ok ? [] : selection.problems,
        },
      };
    }

    const { attempt, job } = current.dispatch;
    const res = await this.options.pool.query<Record<string, unknown>>(
      `SELECT status, result, projection, recorded_at
         FROM attempt_results WHERE attempt_id = $1`,
      [attempt.attemptId],
    );
    const row = res.rows[0];

    // Newer admitted source than the candidate was built from means the current
    // record is stale, whatever it said.
    const stale = job.participants.some((p) => (position.sequences[p.sessionId] ?? 0) > p.sequence);

    const history = await this.options.pool.query<Record<string, unknown>>(
      `SELECT attempt_id, ordinal, status, recorded_at
         FROM attempt_results WHERE project_id = $1 AND attempt_id <> $2
        ORDER BY ordinal DESC LIMIT 10`,
      [this.options.projectId, attempt.attemptId],
    );

    return {
      ok: true,
      status: {
        projectId: this.options.projectId,
        sessionId: sessionId ?? null,
        sourcePosition: position,
        candidate: { candidateDigest: attempt.candidateDigest, participants: job.participants },
        attempt: { attemptId: attempt.attemptId, ordinal: attempt.ordinal },
        state:
          row === undefined ? (stale ? "stale_pending" : "pending") : stale ? "stale" : "current",
        stale,
        result: row === undefined ? null : row["result"],
        checks: row === undefined ? [] : ((row["result"] as { checks?: unknown }).checks ?? []),
        projection: row === undefined ? null : (row["projection"] ?? null),
        historical: history.rows.map((h) => ({
          attemptId: String(h["attempt_id"]),
          ordinal: Number(String(h["ordinal"])),
          status: String(h["status"]),
        })),
      },
    };
  }

  /**
   * Context for a binding.
   *
   * Delegates entirely to the injected Aayush helper. Without it this refuses
   * with an explicit capability problem rather than inventing rendered text —
   * fabricated context is exactly what this product exists to prevent.
   */
  async readContext(
    sessionId: string,
    taskId: string,
  ): Promise<DemoResult<{ readonly context: Record<string, unknown> }>> {
    const binding = this.options.bindings.find((b) => b.sessionId === sessionId);
    if (binding === undefined) {
      return {
        ok: false,
        problems: [problem("SESSION_NOT_BOUND", `${sessionId} is not a demo participant`)],
      };
    }
    if (binding.taskId !== taskId) {
      return {
        ok: false,
        problems: [problem("TASK_NOT_BOUND", `${taskId} is not the task bound to ${sessionId}`)],
      };
    }
    const resolve = this.options.resolveDemoContext;
    if (resolve === undefined) {
      return {
        ok: false,
        problems: [
          problem(
            "CAPABILITY_MISSING",
            "resolveDemoContext is not wired; no context can be produced and none will be invented",
          ),
        ],
      };
    }
    const bundle = await resolve({
      graph: this.options.approved.graph,
      approvedRef: this.options.approved.approvedRef,
      taskId,
    });
    return { ok: true, context: { sessionId, taskId, ...bundle } };
  }
}

export function createDemoRuntime(options: DemoRuntimeOptions): DemoRuntime {
  return new DemoRuntime(options);
}
