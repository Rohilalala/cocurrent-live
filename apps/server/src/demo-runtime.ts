import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import {
  assertCanonicalManifest,
  canonicalHash,
  candidateDigest,
  decideCanStart,
  manifestHash,
  validateSnapshot,
  type BoundaryProblem,
  type CanStartInputs,
  type DomainContextBundle,
  type RunnerJob,
  type RunnerJobParticipant,
} from "@cocurrent/contracts";
import type { PersistedAttempt } from "./attempts.js";
import { prepareDispatch, readCurrentDispatch, readDispatch } from "./dispatch.js";
import { rollback } from "./pool.js";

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

/**
 * Server-resolved eligibility facts, supplied by TRUSTED BOOTSTRAP only.
 *
 * Exactly `CanStartInputs` minus the two things this component already holds:
 * the domain bundle it just built, and the approved reference it was configured
 * with. Everything else here is a fact only the server knows.
 *
 * These are configured in server code by C1. They are NEVER accepted from an
 * HTTP request or read off a model-supplied bundle: a caller that could assert
 * its own scope lease or prerequisite completion could authorize itself.
 */
export type ContextEligibilityFacts = Omit<CanStartInputs, "bundle" | "approved">;

export type GetContextEligibility = (input: {
  readonly sessionId: string;
  readonly taskId: string;
}) => Promise<ContextEligibilityFacts | null> | ContextEligibilityFacts | null;

/**
 * Capture activation, run ONLY after a positive server decision.
 *
 * C1's `activate(binding)` owns idempotent watcher startup, including concurrent
 * calls. Nothing here starts a watcher or caches an authorization: eligibility is
 * re-evaluated on every deliberate context request.
 */
export type OnContextReady = (input: {
  readonly sessionId: string;
  readonly taskId: string;
}) => Promise<void> | void;

/** Aayush context helper. Absent means an explicit capability refusal. */
export type ResolveDemoContext = (input: {
  readonly graph: unknown;
  readonly approvedRef: unknown;
  readonly taskId: string;
}) => Promise<Record<string, unknown>>;

/**
 * Identity of the attempt that is CURRENT right now, with the latest admitted
 * source. `null` when nothing is current or it cannot be resolved: a missing
 * fact is never fabricated.
 */
export interface DemoCurrentIdentity {
  readonly candidateDigest: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly sourcePosition: DemoSourcePosition;
}

/**
 * Priyanshu projection. Pure; this module stores and gates the result.
 *
 * `sourcePosition` describes the RESULT: it comes from the dispatched job, not
 * from whatever has been admitted since. `currentIdentity` describes the project
 * NOW. Conflating the two made a finished old attempt look like the current one
 * against newer source.
 */
export type ProjectDemoStatus = (input: {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly ordinal: number;
  /** The dispatched job's own position. */
  readonly sourcePosition: DemoSourcePosition;
  readonly result: DemoRunnerResult;
  readonly currentIdentity: DemoCurrentIdentity | null;
  readonly previousStatus?: unknown;
  /** Bound by C1's wrapper; passed through untouched when supplied. */
  readonly approvedGraph?: unknown;
  readonly profile?: unknown;
  readonly snapshots?: readonly DemoSnapshotInput[];
  readonly scopes?: unknown;
  /** Required participants the candidate left out (room mode): its evidence is coverage-limited. */
  readonly excludedSessions?: readonly string[];
}) => Record<string, unknown>;

export interface DemoBinding {
  readonly sessionId: string;
  readonly taskId: string;
}

export interface DemoApproved {
  readonly graph: unknown;
  readonly approvedRef: unknown;
  /** When set, the approved reference's graphHash must match it. */
  readonly graphHash?: string;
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
  /** When bound, a capture declaring a different intent revision is refused. */
  readonly intentRevision?: number;
  /** Exactly the participants a candidate requires. Both must have captured. */
  readonly bindings: readonly DemoBinding[];
  readonly approved: DemoApproved;
  /** Optional scope facts bound by C1's wrapper; passed through untouched. */
  readonly scopes?: unknown;
  // Explicitly `| undefined`: the workspace uses exactOptionalPropertyTypes, and
  // a loader that resolved nothing passes undefined rather than omitting the key.
  readonly runDemoCandidate?: RunDemoCandidate | undefined;
  readonly resolveDemoContext?: ResolveDemoContext | undefined;
  readonly projectDemoStatus?: ProjectDemoStatus | undefined;
  /** Trusted bootstrap only. Absent means context cannot authorize coding. */
  readonly getContextEligibility?: GetContextEligibility | undefined;
  /** Awaited only after canStart === true, before an authorized response. */
  readonly onContextReady?: OnContextReady | undefined;
  /**
   * Room mode (M4). When set, the server decides per call which contributions a candidate
   * requires, includes and excludes, and the job's pins, graph and profile come from the room
   * rather than from the fixed values above; `bindings` is then unused.
   */
  readonly selection?: SelectionSource | undefined;
}

export interface SelectedSnapshot {
  readonly sessionId: string;
  readonly sequence: number;
  readonly manifestHash: string;
  readonly manifest: Record<string, unknown>;
  readonly blobsDir: string;
}

/** One room selection: the included snapshots, the job pins, and the rest of its identity. */
export interface SourceSelection {
  /** Included contributions, in session-id order. */
  readonly rows: readonly SelectedSnapshot[];
  readonly pins: {
    readonly epochId: string;
    readonly baseCommit: string;
    readonly specRevision: number;
    readonly checkProfileDigest: string;
    readonly runnerImageDigest: string;
  };
  /** Digest of everything that decides this candidate beyond `rows`: required and excluded. */
  readonly identity: string;
}

export interface SelectionSource {
  /**
   * Run a transaction that takes the room's row lock once nothing of this process is behind it,
   * so that it waits without a connection. Around `bind` and `recording`; absent: run it now.
   */
  whenFree?<T>(work: () => Promise<T>): Promise<T>;
  /** The selection now. Refuses (with the excluded reasons) when nothing can be included. */
  select(db: {
    query: Pool["query"];
  }): Promise<DemoResult<{ readonly selection: SourceSelection }>>;
  /**
   * Inside the attempt's allocation transaction: re-derive the selection under the room lock,
   * refuse when it moved, and persist it with the attempt.
   */
  bind(
    client: PoolClient,
    attempt: PersistedAttempt,
    selection: SourceSelection,
  ): Promise<readonly BoundaryProblem[]>;
  /** The selection identity an attempt was prepared under, or null. */
  identityOf(attemptId: string): Promise<string | null>;
  /**
   * Room mode (M7): the runner input for a job participant that names a contribution VIEW rather
   * than the stored snapshot. Returns the view manifest only when it hashes to the dispatched hash.
   */
  viewOf?(
    participant: RunnerJobParticipant,
    raw: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  /** Inside the result's insert transaction, before the insert (room lock, revision, event). */
  recording?(
    client: PoolClient,
    result: {
      readonly attemptId: string;
      readonly status: string;
      readonly checks?: DemoRunnerResult["checks"];
      /** The runner's list of saved files it did not look at (apps/runner check-file.ts). */
      readonly leftOut?: unknown;
    },
  ): Promise<void>;
  /** The approved graph and profile a job pins (re-hashed), and the attempt's exclusions. */
  approvedFor(
    job: RunnerJob,
    attemptId: string,
  ): Promise<
    DemoResult<{
      readonly graph: unknown;
      readonly profile: unknown;
      readonly scopes: unknown;
      readonly excludedSessions: readonly string[];
    }>
  >;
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

/**
 * Requirement / contract / check IDs a projection says this result affects.
 *
 * Read only from the projection belonging to THIS result. Empty when the
 * projector is not wired or said nothing — never invented.
 */
function affectedIdsOf(projection: Record<string, unknown> | null): readonly string[] {
  if (projection === null) return [];
  const direct = projection["affectedIds"];
  if (Array.isArray(direct)) {
    // Sorted like the collected branch, so the feed's ordering does not depend
    // on which shape the projector happened to emit.
    return direct.filter((v): v is string => typeof v === "string").toSorted();
  }
  const collected = new Set<string>();
  for (const key of ["requirementIds", "contractIds", "checkIds", "acceptanceIds"]) {
    const value = projection[key];
    if (Array.isArray(value)) {
      for (const v of value) if (typeof v === "string") collected.add(v);
    }
  }
  const findings = projection["findings"];
  if (Array.isArray(findings)) {
    for (const f of findings) {
      if (typeof f === "object" && f !== null) {
        const record = f as Record<string, unknown>;
        const id = record["stableKey"] ?? record["id"];
        if (typeof id === "string") collected.add(id);
      }
    }
  }
  return [...collected].toSorted();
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
export async function verifyBlobs(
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
 * Snapshot sequence decision, identity FIRST (D3; docs/SNAPSHOTS.md idempotent ack).
 *
 * An admitted (session, sequence) with the same manifest is a retry of its stored outcome, and
 * with a different manifest a conflict. Only an unseen position is ordered: below the latest
 * admitted it is stale, and anything above it is admitted, gaps included (N then N+2). One
 * statement, so the two facts come from one snapshot.
 */
export async function decideSequence(
  db: { query: Pool["query"] },
  projectId: string,
  sessionId: string,
  sequence: number,
  hash: string,
): Promise<"new" | "replay" | BoundaryProblem> {
  const res = await db.query<{ same: string | null; latest: string | null }>(
    `SELECT (SELECT manifest_hash FROM session_snapshots
              WHERE project_id = $1 AND session_id = $2 AND sequence = $3) AS same,
            (SELECT MAX(sequence)::text FROM session_snapshots
              WHERE project_id = $1 AND session_id = $2) AS latest`,
    [projectId, sessionId, String(sequence)],
  );
  const { same = null, latest = null } = res.rows[0] ?? {};
  if (same !== null) {
    return same === hash
      ? "replay"
      : problem(
          "SEQUENCE_CONFLICT",
          `sequence ${String(sequence)} was already admitted with a different manifest`,
        );
  }
  if (latest !== null && sequence < Number(latest)) {
    return problem(
      "SEQUENCE_STALE",
      `sequence ${String(sequence)} is below the admitted ${latest} and was never admitted`,
    );
  }
  return "new";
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
  /**
   * Single-worker serialization. Every runCurrent joins the SAME chain, so a
   * burst of callers can never launch concurrent runners.
   *
   * The previous shape awaited `this.running` and then had each waiter start its
   * own `runCurrentOnce`, so three concurrent callers plus one repeat produced
   * four runner invocations for one attempt.
   */
  private chain: Promise<void> = Promise.resolve();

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
   * and checks project/epoch/baseline/spec/session identity plus the sequence
   * decision (`decideSequence`). A capture that fails any of these is refused,
   * not stored; an exact retry of an admitted one replays its outcome.
   */
  async ingestSnapshot(input: DemoSnapshotInput): Promise<
    DemoResult<{
      readonly sequence: number;
      readonly manifestHash: string;
      /** True when this exact (session, sequence, manifest) was already admitted (D3). */
      readonly replayed: boolean;
    }>
  > {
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
    if (!Number.isSafeInteger(m.sequence) || m.sequence <= 0) {
      problems.push(problem("BAD_SEQUENCE", "sequence must be a positive safe integer"));
    }
    // D3: identity BEFORE ordering and before the pins. An admitted (session, sequence) with
    // this manifest is a retry of a stored outcome, whatever has moved since.
    if (problems.length === 0) {
      const decided = await decideSequence(
        this.options.pool,
        this.options.projectId,
        m.sessionId,
        m.sequence,
        derived,
      );
      if (decided === "replay") {
        return { ok: true, sequence: m.sequence, manifestHash: derived, replayed: true };
      }
      if (decided !== "new") return { ok: false, problems: [decided] };
    }

    if (m.epochId !== this.options.epochId) {
      problems.push(
        problem("EPOCH_MISMATCH", `snapshot epoch ${m.epochId} is not ${this.options.epochId}`),
      );
    }
    if (m.baseCommit !== this.options.baseCommit) {
      problems.push(problem("BASELINE_MISMATCH", "snapshot baseline is not the demo baseline B"));
    }
    if (
      this.options.intentRevision !== undefined &&
      m.intentRevision !== this.options.intentRevision
    ) {
      problems.push(
        problem(
          "INTENT_REVISION_MISMATCH",
          `snapshot declares intent revision ${String(m.intentRevision)}, not the bound ${String(this.options.intentRevision)}`,
        ),
      );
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
        // A concurrent admission of the same position won: answer as its retry would.
        const raced = await decideSequence(
          this.options.pool,
          this.options.projectId,
          m.sessionId,
          m.sequence,
          derived,
        );
        if (raced === "replay") {
          return { ok: true, sequence: m.sequence, manifestHash: derived, replayed: true };
        }
        return {
          ok: false,
          problems: [
            raced === "new"
              ? problem("SNAPSHOT_ALREADY_ADMITTED", "this session already admitted this manifest")
              : raced,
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
    return { ok: true, sequence: m.sequence, manifestHash: derived, replayed: false };
  }

  /** The latest admitted snapshot for each bound session, or null when incomplete. */
  async latestSelection(): Promise<
    | { readonly ok: false; readonly problems: readonly BoundaryProblem[] }
    | {
        readonly ok: true;
        readonly rows: readonly SelectedSnapshot[];
        /** Room mode only: the whole selection the rows came from. */
        readonly selection?: SourceSelection;
      }
  > {
    // Room mode: the server's per-call selection (required / available / excluded), not a fixed
    // pair of bindings.
    const source = this.options.selection;
    if (source !== undefined) {
      const chosen = await source.select(this.options.pool);
      if (!chosen.ok) return chosen;
      return { ok: true, rows: chosen.selection.rows, selection: chosen.selection };
    }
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
    const specRevision =
      selection.ok && selection.selection !== undefined
        ? selection.selection.pins.specRevision
        : this.options.specRevision;
    return { specRevision, sequences };
  }

  /* ---------------------------------------------------------------------- */
  /* Candidate preparation                                                   */
  /* ---------------------------------------------------------------------- */

  /** The shared RunnerJob for the latest admitted selection. */
  async buildJob(): Promise<
    DemoResult<{ readonly job: RunnerJob; readonly selection?: SourceSelection }>
  > {
    const selection = await this.latestSelection();
    if (!selection.ok) return { ok: false, problems: selection.problems };
    const pins = selection.selection?.pins;

    const participants: RunnerJobParticipant[] = selection.rows.map((r) => ({
      sessionId: r.sessionId,
      manifestHash: r.manifestHash,
      sequence: r.sequence,
    }));

    const job: RunnerJob = {
      projectId: this.options.projectId,
      epochId: pins?.epochId ?? this.options.epochId,
      baseCommit: pins?.baseCommit ?? this.options.baseCommit,
      specRevision: pins?.specRevision ?? this.options.specRevision,
      participants,
      checkProfileDigest: pins?.checkProfileDigest ?? this.options.approved.checkProfileDigest,
      runnerImageDigest: pins?.runnerImageDigest ?? this.options.approved.runnerImageDigest,
      imageIdentityKind: this.options.approved.imageIdentityKind,
      policyVersion: this.options.approved.policyVersion,
    };
    return selection.selection === undefined
      ? { ok: true, job }
      : { ok: true, job, selection: selection.selection };
  }

  /**
   * Prepare the candidate for the current source, if it is not already prepared.
   *
   * Only the LATEST candidate is retained as pending: the request id is derived
   * from the candidate digest, so re-preparing the same source replays instead
   * of allocating, and new source produces a new request id and a new attempt
   * that supersedes the old one.
   */
  /**
   * Prepare the current candidate.
   *
   * Returns the participant positions of the job THAT WAS PERSISTED, taken from
   * the job itself. A caller must not ask `sourcePosition()` for them: that
   * independently reads the LATEST source, so a save admitted between preparing
   * and reading would be attributed to this older attempt.
   */
  async prepareCurrent(): Promise<
    DemoResult<{
      readonly attemptId: string;
      readonly ordinal: number;
      readonly replayed: boolean;
      readonly position: DemoSourcePosition;
    }>
  > {
    const built = await this.buildJob();
    if (!built.ok) return { ok: false, problems: built.problems };
    const digest = candidateDigest(built.job);

    // Room mode: availability can return to an earlier state (a companion comes back), so the
    // same candidate may recur after a different one. The current attempt is kept only when both
    // its candidate and its selection identity match; otherwise a new attempt is prepared, keyed
    // by what it follows so concurrent preparers of the same step replay one another.
    const source = this.options.selection;
    const selection = built.selection;
    let requestId = `demo.${digest.slice(0, 32)}`;
    if (source !== undefined && selection !== undefined) {
      const current = await readCurrentDispatch(this.options.pool, this.options.projectId);
      if (!current.ok) return { ok: false, problems: current.problems };
      const attempt = current.dispatch?.attempt;
      if (
        current.dispatch !== null &&
        attempt !== undefined &&
        attempt.candidateDigest === digest &&
        (await source.identityOf(attempt.attemptId)) === selection.identity
      ) {
        return {
          ok: true,
          attemptId: attempt.attemptId,
          ordinal: attempt.ordinal,
          replayed: true,
          position: this.jobSourcePosition(current.dispatch.job),
        };
      }
      requestId = `room.${canonicalHash({
        digest,
        identity: selection.identity,
        after: attempt?.attemptId ?? null,
      }).slice(0, 32)}`;
    }

    const prepare = () =>
      prepareDispatch(this.options.pool, {
        projectId: this.options.projectId,
        requestId,
        job: built.job,
        ...(source !== undefined && selection !== undefined
          ? {
              within: (client: PoolClient, attempt: PersistedAttempt) =>
                source.bind(client, attempt, selection),
            }
          : {}),
      });
    const prepared = await this.whenFree(prepare);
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
      // From the persisted job, not from whatever is latest right now.
      position: this.jobSourcePosition(prepared.dispatch.job),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Execution                                                               */
  /* ---------------------------------------------------------------------- */

  private whenFree<T>(work: () => Promise<T>): Promise<T> {
    const source = this.options.selection;
    return source?.whenFree === undefined ? work() : source.whenFree(work);
  }

  /**
   * Run the current pending candidate, once, and store its actual result.
   *
   * One job at a time: a second call while one is in flight joins the first
   * rather than starting a competing run.
   */
  async runCurrent(): Promise<DemoResult<{ readonly attemptId: string; readonly status: string }>> {
    const previous = this.chain;
    const gate = Promise.withResolvers<void>();
    this.chain = previous.then(() => gate.promise);
    await previous;
    try {
      return await this.runCurrentOnce();
    } finally {
      gate.resolve();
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

    const { attempt, job } = current.dispatch;

    // An attempt that already has a stored result is TERMINAL. Re-requesting it
    // returns what was persisted rather than executing it a second time.
    const existing = await this.storedResult(attempt.attemptId);
    if (existing !== null) {
      return { ok: true, attemptId: attempt.attemptId, status: String(existing["status"]) };
    }

    // The snapshots handed to the runner come from the DISPATCHED JOB, matched on
    // (sessionId, sequence, manifestHash). Using the latest admitted selection
    // paired sequence-2 bytes with a sequence-1 job: a newer save may supersede
    // an old job, but must never substitute bytes under its old identity.
    const inputs = await this.snapshotsForJob(job);
    if (!inputs.ok) return { ok: false, problems: inputs.problems };

    this.events.emit("running", { attemptId: attempt.attemptId, ordinal: attempt.ordinal });

    // Room mode: the profile content is the room's APPROVED profile, re-hashed against the job's
    // pin, never whatever this process was configured with.
    let profile = this.options.approved.profile;
    if (this.options.selection !== undefined) {
      const approved = await this.options.selection.approvedFor(job, attempt.attemptId);
      if (!approved.ok) return { ok: false, problems: approved.problems };
      profile = approved.profile;
    }

    const result = await runner({
      job,
      attemptId: attempt.attemptId,
      snapshots: inputs.snapshots,
      profile,
    });

    const stored = await this.recordResult(result);
    if (!stored.ok) return { ok: false, problems: stored.problems };
    return { ok: true, attemptId: attempt.attemptId, status: stored.status };
  }

  /** The persisted result row for an attempt, or null. */
  private async storedResult(attemptId: string): Promise<Record<string, unknown> | null> {
    const res = await this.options.pool.query<Record<string, unknown>>(
      `SELECT attempt_id, candidate_digest, ordinal, status, result, projection, recorded_at
         FROM attempt_results WHERE attempt_id = $1`,
      [attemptId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * The exact snapshots a job was dispatched against.
   *
   * Matched on (sessionId, sequence, manifestHash) from `job.participants`, so
   * the bytes a runner sees are the bytes the candidate identity was computed
   * from. An input that is missing, or whose stored manifest hash disagrees, is
   * REFUSED — never silently replaced by whatever is newest.
   */
  async snapshotsForJob(
    job: RunnerJob,
  ): Promise<DemoResult<{ readonly snapshots: readonly DemoSnapshotInput[] }>> {
    const problems: BoundaryProblem[] = [];
    const snapshots: DemoSnapshotInput[] = [];

    for (const p of job.participants) {
      const res = await this.options.pool.query<Record<string, unknown>>(
        `SELECT manifest_hash, manifest, blobs_dir
           FROM session_snapshots
          WHERE project_id = $1 AND session_id = $2 AND sequence = $3`,
        [this.options.projectId, p.sessionId, String(p.sequence)],
      );
      const row = res.rows[0];
      if (row === undefined) {
        problems.push(
          problem(
            "DISPATCHED_SNAPSHOT_UNAVAILABLE",
            `no admitted snapshot for ${p.sessionId} at sequence ${String(p.sequence)}`,
          ),
        );
        continue;
      }
      if (String(row["manifest_hash"]) !== p.manifestHash) {
        // A contribution view (M7) is its stored snapshot with recorded scopes removed, re-hashed.
        const view = await this.options.selection?.viewOf?.(
          p,
          row["manifest"] as Record<string, unknown>,
        );
        if (view !== undefined && view !== null) {
          snapshots.push({ manifest: view, blobsDir: String(row["blobs_dir"]) });
          continue;
        }
        problems.push(
          problem(
            "DISPATCHED_SNAPSHOT_MISMATCH",
            `${p.sessionId} sequence ${String(p.sequence)} is stored as ${String(row["manifest_hash"]).slice(0, 12)}, not the dispatched ${p.manifestHash.slice(0, 12)}`,
          ),
        );
        continue;
      }
      snapshots.push({
        manifest: row["manifest"] as Record<string, unknown>,
        blobsDir: String(row["blobs_dir"]),
      });
    }

    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, snapshots };
  }

  /** The source position a JOB describes, taken from the job itself. */
  private jobSourcePosition(job: RunnerJob): DemoSourcePosition {
    const sequences: Record<string, number> = {};
    for (const p of job.participants) sequences[p.sessionId] = p.sequence;
    return { specRevision: job.specRevision, sequences };
  }

  /**
   * Identity of the attempt the project currently regards as current, paired
   * with the LATEST admitted source. Null when nothing is current or it cannot
   * be resolved — never fabricated.
   */
  private async currentIdentity(): Promise<DemoCurrentIdentity | null> {
    const current = await readCurrentDispatch(this.options.pool, this.options.projectId);
    if (!current.ok || current.dispatch === null) return null;
    return {
      candidateDigest: current.dispatch.attempt.candidateDigest,
      attemptId: current.dispatch.attempt.attemptId,
      ordinal: current.dispatch.attempt.ordinal,
      sourcePosition: await this.sourcePosition(),
    };
  }

  /**
   * Store an actual runner result against the attempt it was dispatched under.
   *
   * A result whose candidate or attempt does not match the dispatch is refused
   * outright. A result for an attempt that has since been superseded IS stored —
   * historically — because discarding it would lose real evidence, but it can
   * never become current status: `readStatus` reads the current attempt.
   */
  async recordResult(result: DemoRunnerResult): Promise<
    DemoResult<{
      readonly historical: boolean;
      readonly status: string;
      readonly replayed: boolean;
    }>
  > {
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

    // An attempt records ONE result. An exact replay is idempotent and silent; a
    // CONTRADICTORY second payload is refused. The previous shape relied on
    // ON CONFLICT DO NOTHING, which preserved the stored failure but still
    // returned ok:true and emitted the unpersisted passing result.
    const already = await this.storedResult(result.attemptId);
    if (already !== null) {
      const persisted = already["result"];
      const same = canonicalHash(persisted as never) === canonicalHash(result as never);
      if (same) {
        return {
          ok: true,
          historical: await this.isHistorical(dispatch.dispatch.job, result.attemptId),
          status: String(already["status"]),
          replayed: true,
        };
      }
      return {
        ok: false,
        problems: [
          problem(
            "RESULT_ALREADY_RECORDED",
            `attempt ${result.attemptId} already recorded status ${String(already["status"])}; a contradictory second result is refused`,
          ),
        ],
      };
    }

    // The RESULT's own source position, taken from the job it was dispatched
    // against rather than from whatever has been admitted since.
    const resultPosition = this.jobSourcePosition(dispatch.dispatch.job);
    const currentIdentity = await this.currentIdentity();
    const historical = await this.isHistorical(dispatch.dispatch.job, result.attemptId);

    let projection: Record<string, unknown> | null = null;
    const project = this.options.projectDemoStatus;
    if (project !== undefined) {
      const inputs = await this.snapshotsForJob(dispatch.dispatch.job);
      // Room mode: the graph and profile the job pins, the declared scopes and the required
      // participants this candidate excluded, all resolved by the server for THIS attempt.
      let approved: {
        graph: unknown;
        profile: unknown;
        scopes: unknown;
        excludedSessions?: readonly string[];
      } = {
        graph: this.options.approved.graph,
        profile: this.options.approved.profile,
        scopes: this.options.scopes,
      };
      if (this.options.selection !== undefined) {
        const resolved = await this.options.selection.approvedFor(
          dispatch.dispatch.job,
          result.attemptId,
        );
        if (!resolved.ok) return { ok: false, problems: resolved.problems };
        approved = resolved;
      }
      projection = project({
        job: dispatch.dispatch.job,
        attemptId: result.attemptId,
        ordinal: dispatch.dispatch.attempt.ordinal,
        sourcePosition: resultPosition,
        result,
        currentIdentity,
        approvedGraph: approved.graph,
        profile: approved.profile,
        ...(inputs.ok ? { snapshots: inputs.snapshots } : {}),
        ...(approved.scopes === undefined ? {} : { scopes: approved.scopes }),
        ...(approved.excludedSessions === undefined
          ? {}
          : { excludedSessions: approved.excludedSessions }),
      });
    }

    // One transaction: a room-mode source records the outcome on its room (M5 delivery vector)
    // together with the result row, never one without the other.
    const { ordinal } = dispatch.dispatch.attempt;
    await this.whenFree(async () => {
      const client = await this.options.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        await this.options.selection?.recording?.(client, {
          attemptId: result.attemptId,
          status: result.status,
          checks: result.checks,
          leftOut: (result as { leftOut?: unknown }).leftOut,
        });
        await client.query(
          `INSERT INTO attempt_results
           (attempt_id, project_id, candidate_digest, ordinal, status, result, projection)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
          [
            result.attemptId,
            this.options.projectId,
            result.candidateDigest,
            String(ordinal),
            result.status,
            JSON.stringify(result),
            projection === null ? null : JSON.stringify(projection),
          ],
        );
        await client.query("COMMIT");
      } catch (cause) {
        broken = await rollback(client);
        throw cause;
      } finally {
        client.release(broken);
      }
    });

    // Emit ONLY what was persisted, carrying the RESULT's own identity. The feed
    // never relabels a historical result with another attempt's identity.
    const stored = await this.storedResult(result.attemptId);
    const authoritative = (stored?.["result"] ?? result) as DemoRunnerResult;
    const status = String(stored?.["status"] ?? result.status);
    this.events.emit("result", {
      attemptId: result.attemptId,
      candidateDigest: result.candidateDigest,
      ordinal: dispatch.dispatch.attempt.ordinal,
      status,
      checks: authoritative.checks ?? [],
      sourcePosition: resultPosition,
      affectedIds: affectedIdsOf(projection),
      historical,
    });
    return { ok: true, historical, status, replayed: false };
  }

  /**
   * A result is historical when it is not the current attempt, OR when its own
   * dispatched source has already been superseded by a newer admitted sequence.
   *
   * The second half matters even before a replacement attempt is prepared: a
   * save alone must make the old result noncurrent.
   */
  private async isHistorical(job: RunnerJob, attemptId: string): Promise<boolean> {
    const current = await readCurrentDispatch(this.options.pool, this.options.projectId);
    if (!current.ok) return true;
    if (current.dispatch === null || current.dispatch.attempt.attemptId !== attemptId) return true;
    const latest = await this.sourcePosition();
    return job.participants.some((p) => (latest.sequences[p.sessionId] ?? 0) > p.sequence);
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
        // A stored projection was computed when its attempt WAS current. Once a
        // newer save arrives it is no longer a statement about now, so it is not
        // presented as the current projection; it stays visible, labelled.
        projection: row === undefined || stale ? null : (row["projection"] ?? null),
        supersededProjection: row !== undefined && stale ? (row["projection"] ?? null) : null,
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
    const envelope = await resolve({
      graph: this.options.approved.graph,
      approvedRef: this.options.approved.approvedRef,
      taskId,
    });

    // The bridge returns an ENVELOPE, not a bundle. Spreading it into the
    // response would publish `ok`, `code` and `reasons` as if they were bundle
    // fields, and would turn a refusal into a successful-looking context.
    if (typeof envelope !== "object" || envelope === null) {
      return {
        ok: false,
        problems: [problem("BAD_CONTEXT_ENVELOPE", "context bridge did not return an object")],
      };
    }
    const e = envelope as Record<string, unknown>;
    if (e["ok"] === false) {
      const reasons = Array.isArray(e["reasons"]) ? (e["reasons"] as unknown[]) : [];
      return {
        ok: false,
        problems: [
          problem(
            typeof e["code"] === "string" ? e["code"] : "CONTEXT_REFUSED",
            reasons.length > 0
              ? reasons.map((r) => String(r)).join("; ")
              : "context bridge refused",
          ),
        ],
      };
    }
    if (e["ok"] !== true) {
      return {
        ok: false,
        problems: [problem("BAD_CONTEXT_ENVELOPE", "context envelope has no ok discriminator")],
      };
    }
    const bundle = e["bundle"];
    if (typeof bundle !== "object" || bundle === null || Array.isArray(bundle)) {
      return {
        ok: false,
        problems: [
          problem("BAD_CONTEXT_ENVELOPE", "successful context envelope carries no bundle"),
        ],
      };
    }
    if (typeof e["taskId"] === "string" && e["taskId"] !== taskId) {
      return {
        ok: false,
        problems: [
          problem("CONTEXT_TASK_MISMATCH", `bridge answered for task ${String(e["taskId"])}`),
        ],
      };
    }

    const domainBundle = bundle as unknown as DomainContextBundle;

    // The runtime project and the approved reference must agree BEFORE any graph
    // text is released. A mismatch is not a warning to attach to the payload.
    const approvedRef = this.options.approved.approvedRef as {
      projectId?: unknown;
      specRevision?: unknown;
      graphHash?: unknown;
    } | null;
    if (typeof approvedRef !== "object" || approvedRef === null) {
      return {
        ok: false,
        problems: [problem("APPROVED_REF_UNRESOLVED", "no approved reference is configured")],
      };
    }
    if (approvedRef.projectId !== this.options.projectId) {
      return {
        ok: false,
        problems: [
          problem(
            "PROJECT_MISMATCH",
            `approved reference is for ${String(approvedRef.projectId)}, not ${this.options.projectId}`,
          ),
        ],
      };
    }
    if (!Number.isSafeInteger(approvedRef.specRevision)) {
      return {
        ok: false,
        problems: [
          problem(
            "APPROVED_REVISION_UNRESOLVED",
            "approved reference carries no usable specRevision",
          ),
        ],
      };
    }
    const expectedGraphHash = this.options.approved.graphHash;
    if (
      expectedGraphHash !== undefined &&
      typeof approvedRef.graphHash === "string" &&
      approvedRef.graphHash !== expectedGraphHash
    ) {
      return {
        ok: false,
        problems: [
          problem(
            "GRAPH_HASH_MISMATCH",
            "the approved reference does not describe the bound graph",
          ),
        ],
      };
    }

    // Eligibility is a SERVER fact. Absent means we cannot authorize, and we
    // refuse rather than assuming scope granted or prerequisites complete.
    const getEligibility = this.options.getContextEligibility;
    if (getEligibility === undefined) {
      return {
        ok: false,
        problems: [
          problem(
            "ELIGIBILITY_UNAVAILABLE",
            "getContextEligibility is not wired; coding cannot be authorized without server-resolved eligibility",
          ),
        ],
      };
    }
    const facts = await getEligibility({ sessionId, taskId });
    if (facts === null || typeof facts !== "object") {
      return {
        ok: false,
        problems: [
          problem("ELIGIBILITY_UNAVAILABLE", `no eligibility could be resolved for ${sessionId}`),
        ],
      };
    }

    // The SHARED decision, over the actual domain bundle and the runtime
    // approved reference. A canStart arriving on the bundle is ignored.
    const decision = decideCanStart({
      bundle: domainBundle,
      approved: approvedRef as unknown as CanStartInputs["approved"],
      expectedSpecRevision: facts.expectedSpecRevision,
      expectedIntentRevision: facts.expectedIntentRevision,
      currentIntentRevision: facts.currentIntentRevision,
      satisfiedPrerequisiteTaskIds: facts.satisfiedPrerequisiteTaskIds,
      ambiguousTaskIds: facts.ambiguousTaskIds,
      scopeEligibility: facts.scopeEligibility,
      scopeConflicts: facts.scopeConflicts,
      verificationSetupComplete: facts.verificationSetupComplete,
    });

    // Capture is activated only by a positive decision, and only before an
    // authorized response is returned.
    if (decision.canStart) {
      const activate = this.options.onContextReady;
      if (activate !== undefined) {
        try {
          await activate({ sessionId, taskId });
        } catch (err) {
          return {
            ok: false,
            problems: [
              problem(
                "CAPTURE_ACTIVATION_FAILED",
                `capture could not be activated: ${err instanceof Error ? err.message : "unknown"}`,
              ),
            ],
          };
        }
      }
    }

    // FLAT payload: the domain bundle's own fields, the identity the SERVER
    // resolved, and the decision. `canStart` comes from the decision alone, and
    // spreading the bundle first means a spoofed one cannot overwrite it.
    return {
      ok: true,
      context: {
        ...(domainBundle as unknown as Record<string, unknown>),
        projectId: this.options.projectId,
        sessionId,
        taskId,
        canStart: decision.canStart,
        reasons: decision.reasons,
        verificationState: decision.verificationState,
      },
    };
  }
}

export function createDemoRuntime(options: DemoRuntimeOptions): DemoRuntime {
  return new DemoRuntime(options);
}
