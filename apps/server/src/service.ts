import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import type { BoundaryProblem } from "@cocurrent/contracts";
import type { DemoRuntime } from "./demo-runtime.js";
import type { ProjectOwnership } from "./ownership.js";
import type { DemoReadiness, DemoReadinessCheck } from "./demo-server.js";

/**
 * Scheduling and lifecycle for the single-owner local pilot service.
 *
 * WHAT THIS GUARANTEES. While ownership is held, a pending dispatch that already
 * exists in the database is resumed automatically on startup — no operator call,
 * no test calling runCurrent on its behalf. Transient failures retry with
 * bounded backoff and a visible failure state.
 *
 * WHAT IT DOES NOT. Not exactly-once physical execution. A process can die after
 * a runner produced its answer and before the result is committed; that work is
 * simply re-run. The honest guarantee is AT-LEAST-ONCE execution with idempotent
 * persisted results: `recordResult` refuses a contradictory second answer for an
 * attempt, so a duplicate run cannot rewrite a stored one.
 *
 * No second queue framework. Scheduling is a single serialized loop that reads
 * the current pending dispatch; the runtime's own rules decide what is current.
 */

export interface ServiceSchedulerOptions {
  readonly runtime: DemoRuntime;
  readonly pool: Pool;
  readonly projectId: string;
  readonly ownership: ProjectOwnership;
  /** Bounded retry for transient failures. */
  readonly maxAttemptsPerCycle?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Injected for tests; defaults to real timers. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onEvent?: (event: string, payload: Record<string, unknown>) => void;
  /**
   * Asked before each preparation: the place to hold until the result is stored, or why there is
   * nothing to prepare. Absent: prepare at once. `signal` aborts when this service stops.
   */
  readonly turn?: (
    signal: AbortSignal,
  ) => Promise<{ readonly release: () => void } | { readonly idle: readonly BoundaryProblem[] }>;
}

export const SERVICE_STATES = [
  "starting",
  "idle",
  "scheduling",
  "retrying",
  "degraded",
  "ownership_lost",
  "draining",
  "stopped",
] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];

/**
 * BOUNDED, credential-safe error identity.
 *
 * Never the raw `message`. A driver puts whatever it likes in there — a
 * connection string, a failing statement, a token echoed back by a server — and
 * this string is surfaced in `currentState().problems` and in emitted
 * diagnostics. Only a short identifier-shaped `code` or `name` is accepted, so
 * a value carrying spaces, punctuation or a URL cannot pass through at all.
 */
const SAFE_ERROR_IDENTITY = /^[A-Za-z0-9_.-]{1,40}$/;

export function describeError(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const e = err as { code?: unknown; name?: unknown };
    if (typeof e.code === "string" && SAFE_ERROR_IDENTITY.test(e.code)) return e.code;
    if (typeof e.code === "number" && Number.isFinite(e.code)) return String(e.code);
    if (typeof e.name === "string" && SAFE_ERROR_IDENTITY.test(e.name)) return e.name;
    return "unidentified error";
  }
  return "unknown error";
}

/**
 * Storage readiness proven by WRITING, not by existence.
 *
 * `existsSync` was previously reported as "present and writable", which is a
 * claim the check never made. A read-only or full directory exists happily and
 * then fails at the first capture.
 */
export async function storageProbe(dir: string): Promise<{ ok: boolean; detail: string }> {
  // UNIQUE PER INVOCATION. A pid-only name made every concurrent probe after the
  // first fail with EEXIST against a perfectly writable directory, and made the
  // path collide with anything already sitting there.
  const probe = join(dir, `.cocurrent-write-probe-${String(process.pid)}-${randomUUID()}`);
  let handle;
  // Only an artifact THIS call created may be removed. The previous `finally`
  // unlinked the path even when open() had failed, so a probe deleted a
  // pre-existing file it never created.
  let created = false;
  try {
    handle = await open(probe, "wx");
    created = true;
    await handle.write("probe");
  } catch (err) {
    const code = describeError(err);
    return {
      ok: false,
      detail: code === "ENOENT" ? "directory is absent" : `not writable: ${code}`,
    };
  } finally {
    await handle?.close().catch(() => undefined);
    if (created) await unlink(probe).catch(() => undefined);
  }
  return { ok: true, detail: "present and writable (verified by write)" };
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class ServiceScheduler {
  private readonly o: ServiceSchedulerOptions;
  private state: ServiceState = "starting";
  private lastProblems: readonly BoundaryProblem[] = [];
  private consecutiveFailures = 0;
  private chain: Promise<void> = Promise.resolve();
  private stopping = false;
  /** Lifecycle: ownership loss and shutdown. Never reset. */
  private readonly abort = new AbortController();
  /** Aborted by every stop, so that nothing waits for a turn it will never use. */
  private readonly leaving = new AbortController();
  /**
   * Per-job cancellation. Superseding aborts ONLY this, so a newer save can
   * cancel the in-flight attempt without stopping the service. A fresh
   * controller is minted for every job: an aborted one is never reused.
   */
  private jobAbort = new AbortController();
  /** Set when a cycle is requested while one is already running. */
  private requested = false;
  /** The DISPATCHED position of the attempt currently executing, or null. */
  private inFlight: { attemptId: string; sequences: Record<string, number> } | null = null;
  /** Highest sequence admitted per session, including while nothing is in flight. */
  private admitted: Record<string, number> = {};

  constructor(options: ServiceSchedulerOptions) {
    this.o = options;
    // Fail closed: ownership loss stops admission and scheduling immediately.
    options.ownership.events.once("lost", (info: { reason?: string }) => {
      this.state = "ownership_lost";
      this.lastProblems = [
        {
          code: "OWNERSHIP_LOST",
          detail: info?.reason ?? "the ownership session ended; this process must not keep working",
        },
      ];
      this.stopping = true;
      // Abort bounded in-flight execution rather than letting a zombie finish.
      // Ownership loss cancels BOTH the lifecycle and the current job.
      this.abort.abort();
      this.jobAbort.abort();
      this.leaving.abort();
      this.emit("ownership", { state: this.state, reason: this.lastProblems[0]?.detail });
    });
  }

  /** Lifecycle signal: aborted by ownership loss or shutdown. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  /**
   * The signal for the CURRENT job. Read at call time by the launcher's runner
   * wrapper, so each attempt receives its own cancellation scope.
   */
  currentJobSignal(): AbortSignal {
    return this.jobAbort.signal;
  }

  /**
   * Newer valid source has been persisted for one session.
   *
   * Aborts the in-flight attempt ONLY when that attempt is actually superseded,
   * i.e. the admitted sequence is ahead of the sequence the running job was
   * dispatched against. An admission that merely completes the participant set,
   * or that repeats a sequence the job already covers, cancels nothing —
   * cancelling there would abort the very work the save was meant to trigger.
   */
  supersede(sessionId: string, sequence: number): boolean {
    // RECORD FIRST, unconditionally. A save can be admitted while preparation is
    // still awaiting, when there is no in-flight job to compare against yet.
    // Dropping it there let a job that was already superseded before it started
    // run to completion with a live signal.
    const seen = this.admitted[sessionId];
    if (seen === undefined || sequence > seen) this.admitted[sessionId] = sequence;
    return this.supersedeCheck();
  }

  /**
   * Abort the in-flight attempt if any admitted sequence is ahead of the
   * position THAT ATTEMPT was dispatched against.
   *
   * Compared against the immutable participant positions of the persisted job,
   * never against whatever source happens to be latest now.
   */
  private supersedeCheck(): boolean {
    const flight = this.inFlight;
    if (flight === null) return false;
    if (this.jobAbort.signal.aborted) return false;
    for (const [sessionId, sequence] of Object.entries(this.admitted)) {
      const running = flight.sequences[sessionId];
      // A session the running job does not cover supersedes nothing: an
      // admission that merely completes the participant set must not cancel the
      // very work it was meant to trigger.
      if (running === undefined || !(sequence > running)) continue;
      this.emit("superseded", {
        sessionId,
        admittedSequence: sequence,
        runningSequence: running,
        attemptId: flight.attemptId,
      });
      this.jobAbort.abort();
      return true;
    }
    return false;
  }

  /**
   * True once the lifecycle has ended, so a late result may not overwrite it.
   *
   * `ownership_lost`, `draining` and `stopped` are terminal. A success or an
   * exception that lands after one of them must not report a healthy state.
   */
  private terminal(): boolean {
    return this.state === "ownership_lost" || this.state === "draining" || this.state === "stopped";
  }

  /**
   * Re-check lifecycle and ownership after an await. Returns true when the
   * caller must stop immediately without touching state further.
   */
  private lifecycleEnded(): boolean {
    if (this.terminal()) return true;
    if (this.stopping) {
      this.state = "draining";
      return true;
    }
    if (!this.o.ownership.held()) {
      this.state = "ownership_lost";
      this.lastProblems = [
        {
          code: "OWNERSHIP_LOST",
          detail: "ownership ended while a cycle was in flight; this process must not keep working",
        },
      ];
      this.emit("ownership", { state: this.state, reason: this.lastProblems[0]?.detail });
      return true;
    }
    return false;
  }

  currentState(): { state: ServiceState; problems: readonly BoundaryProblem[] } {
    return { state: this.state, problems: this.lastProblems };
  }

  private emit(event: string, payload: Record<string, unknown>): void {
    this.o.onEvent?.(event, payload);
  }

  /**
   * Resume whatever is already pending, then settle.
   *
   * Called once at startup and again whenever new source is admitted. It does
   * NOT allocate a new attempt merely to poll: `prepareCurrent` replays for
   * unchanged source, so an idle service does not grow the ordinal sequence.
   */
  request(reason: string): void {
    if (this.stopping) return;
    this.requested = true;
    // An exception must NOT vanish here. The old `.catch(() => undefined)`
    // discarded a thrown database or runtime error, so it bypassed retry and
    // left the state looking idle. drain() now owns bounded handling and this
    // catch only records what escaped it.
    this.chain = this.chain
      .then(() => this.drain(reason))
      .catch((err: unknown) => {
        if (this.terminal()) return;
        this.state = "degraded";
        this.lastProblems = [{ code: "SCHEDULER_EXCEPTION", detail: describeError(err) }];
        this.emit("degraded", { problems: ["SCHEDULER_EXCEPTION"], detail: describeError(err) });
      });
  }

  /** Await whatever is currently scheduled. Test/shutdown helper. */
  async settle(): Promise<void> {
    await this.chain;
  }

  private async drain(reason: string): Promise<void> {
    while (this.requested && !this.stopping) {
      this.requested = false;
      await this.cycle(reason);
    }
  }

  private async cycle(reason: string): Promise<void> {
    const maxAttempts = this.o.maxAttemptsPerCycle ?? 4;
    const base = this.o.baseBackoffMs ?? 250;
    const cap = this.o.maxBackoffMs ?? 4000;
    const sleep = this.o.sleep ?? defaultSleep;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Ownership and lifecycle are re-checked every cycle. A process that lost
      // the lock must not schedule, however healthy it looks locally.
      if (this.lifecycleEnded()) return;

      this.state = "scheduling";
      this.emit("scheduling", { reason, attempt });

      // Every job gets a FRESH cancellation scope. Reusing an aborted
      // controller would make the next attempt start already cancelled.
      if (this.jobAbort.signal.aborted) this.jobAbort = new AbortController();

      let prepared;
      let executed;
      try {
        // Held from here, so the attempt takes the newest work at the moment it starts, and given
        // back before any backoff.
        let release: (() => void) | undefined;
        try {
          if (this.o.turn !== undefined) {
            const turn = await this.o.turn(this.leaving.signal);
            if ("release" in turn) release = turn.release;
            if (this.lifecycleEnded()) return;
            if ("idle" in turn) {
              this.state = "idle";
              this.lastProblems = turn.idle;
              this.emit("idle", { reason, problems: turn.idle.map((p) => p.code) });
              return;
            }
          }
          prepared = await this.o.runtime.prepareCurrent();
          // A save between selection and dispatch: take the newer work now, not after the line.
          for (
            let again = this.o.turn === undefined ? 3 : 0;
            again < 3 && !prepared.ok;
            again += 1
          ) {
            if (!prepared.problems.some((p) => p.code === "SELECTION_CHANGED")) break;
            prepared = await this.o.runtime.prepareCurrent();
          }
          // Preparation is an await. Ownership may have ended inside it, and a
          // process that no longer owns the project must not start a runner.
          if (this.lifecycleEnded()) return;
          if (prepared.ok) {
            // What THIS job is running against comes from the job that was
            // persisted, so supersession compares against the attempt actually
            // dispatched rather than against whatever source is latest now.
            this.inFlight = {
              attemptId: prepared.attemptId,
              sequences: { ...prepared.position.sequences },
            };
            // A save admitted while preparation was awaiting is already recorded;
            // apply it now, before this job starts, rather than losing it.
            this.supersedeCheck();
            try {
              executed = await this.o.runtime.runCurrent();
            } finally {
              this.inFlight = null;
            }
            if (this.lifecycleEnded()) return;
          }
        } finally {
          release?.();
        }
      } catch (err) {
        // An exception raised because the lifecycle ended must not be reported
        // as a transient scheduler failure over the terminal state.
        if (this.lifecycleEnded()) return;
        // A THROWN transient failure is retried on the same bounded budget as a
        // returned one, and ends visibly degraded rather than silently idle.
        this.lastProblems = [{ code: "SCHEDULER_EXCEPTION", detail: describeError(err) }];
        this.consecutiveFailures += 1;
        if (attempt < maxAttempts) {
          this.state = "retrying";
          const wait = Math.min(cap, base * 2 ** (attempt - 1));
          this.emit("retrying", { attempt, waitMs: wait, problems: ["SCHEDULER_EXCEPTION"] });
          await sleep(wait);
          if (this.lifecycleEnded()) return;
          continue;
        }
        this.state = "degraded";
        this.emit("degraded", {
          problems: ["SCHEDULER_EXCEPTION"],
          consecutiveFailures: this.consecutiveFailures,
        });
        return;
      }

      if (!prepared.ok) {
        // Not an error: usually "no complete participant set yet".
        this.state = "idle";
        this.lastProblems = prepared.problems;
        this.emit("idle", { reason, problems: prepared.problems.map((p) => p.code) });
        return;
      }

      if (executed === undefined) return;
      if (executed.ok) {
        this.consecutiveFailures = 0;
        this.lastProblems = [];
        this.state = "idle";
        this.emit("executed", { attemptId: executed.attemptId, status: executed.status });
        return;
      }

      this.lastProblems = executed.problems;
      const codes = executed.problems.map((p) => p.code);

      // A setup gap is a STATE, not a transient error: retrying a missing runner
      // in a tight loop would burn the backoff budget and tell the operator
      // nothing new.
      if (codes.includes("SETUP_REQUIRED") || codes.includes("NO_CURRENT_DISPATCH")) {
        this.state = "idle";
        this.emit("idle", { reason, problems: codes });
        return;
      }

      this.consecutiveFailures += 1;
      if (attempt < maxAttempts) {
        this.state = "retrying";
        const wait = Math.min(cap, base * 2 ** (attempt - 1));
        this.emit("retrying", { attempt, waitMs: wait, problems: codes });
        await sleep(wait);
        if (this.lifecycleEnded()) return;
        continue;
      }

      // Bounded: stop retrying, stay visible rather than silently looping.
      this.state = "degraded";
      this.emit("degraded", { problems: codes, consecutiveFailures: this.consecutiveFailures });
      return;
    }
  }

  /**
   * SIGTERM path: stop admission and scheduling, let bounded work finish or be
   * aborted, then release ownership.
   */
  async shutdown(opts: { abortInFlight?: boolean } = {}): Promise<void> {
    this.stopping = true;
    this.state = "draining";
    this.leaving.abort();
    this.emit("draining", { abortInFlight: opts.abortInFlight === true });
    if (opts.abortInFlight === true) {
      this.abort.abort();
      this.jobAbort.abort();
    }
    // Wait for the scheduling chain to unwind rather than cutting it mid-write.
    await this.chain.catch(() => undefined);
    await this.o.ownership.release();
    this.state = "stopped";
    this.emit("stopped", {});
  }
}

export interface ReadinessInputs {
  readonly pool: Pool;
  readonly projectId: string;
  readonly ownership: ProjectOwnership;
  readonly scheduler: ServiceScheduler;
  readonly bindings: readonly { readonly sessionId: string; readonly taskId: string }[];
  /**
   * Capabilities the launcher wired. Absent ones are NAMED, never faked.
   *
   * `required` gates readiness because this workflow cannot verify saved source
   * without them. `optional` is reported but does not block: a missing
   * projection leaves status usable with `projection: null`.
   */
  readonly capabilities: Readonly<Record<string, boolean>>;
  readonly requiredCapabilities: readonly string[];
  /**
   * Actual writability of the capture/blob root. Existence is not proof; the
   * launcher supplies a probe that writes and removes a file.
   */
  readonly storageOk: () => Promise<{ ok: boolean; detail: string }>;
  readonly migrationsOk: () => Promise<{ ok: boolean; detail: string }>;
  readonly bootstrapOk: { ok: boolean; detail: string };
}

/**
 * Readiness for THIS workflow.
 *
 * A 501-only server is never called ready here: readiness requires the working
 * capabilities to be present, not merely a listening socket. `setup_required` is
 * reported distinctly from `ready` and from `not_ready`, and whether sessions
 * are bound is stated rather than assumed.
 */
export async function serviceReadiness(inputs: ReadinessInputs): Promise<DemoReadiness> {
  const checks: DemoReadinessCheck[] = [];

  // Database.
  let dbOk = false;
  try {
    await inputs.pool.query("SELECT 1");
    dbOk = true;
    checks.push({ name: "database", ok: true, detail: "connection established" });
  } catch (err) {
    const code =
      typeof err === "object" &&
      err !== null &&
      typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "unknown";
    checks.push({ name: "database", ok: false, detail: `error code ${code}` });
  }

  const migrations = dbOk
    ? await inputs.migrationsOk()
    : { ok: false, detail: "not checked; database unavailable" };
  checks.push({ name: "migrations", ok: migrations.ok, detail: migrations.detail });

  checks.push({ name: "bootstrap", ok: inputs.bootstrapOk.ok, detail: inputs.bootstrapOk.detail });

  // Worker ownership. Verified against the database, not assumed from a flag.
  const owns = await inputs.ownership.verify();
  checks.push({
    name: "worker_ownership",
    ok: owns,
    detail: owns
      ? `this process owns project ${inputs.projectId}`
      : "ownership is not held; this process must not schedule work",
  });

  // Capabilities. Required keys are ENUMERATED, so a key the launcher never
  // reported counts as missing. The old calculation iterated only the entries
  // present in the map, which let an omitted required capability look wired.
  const missing = inputs.requiredCapabilities.filter((name) => inputs.capabilities[name] !== true);
  const optionalAbsent = Object.entries(inputs.capabilities)
    .filter(([name, present]) => present !== true && !inputs.requiredCapabilities.includes(name))
    .map(([name]) => name);
  checks.push({
    name: "capabilities",
    ok: missing.length === 0,
    // Report only what was CHECKED. There is no list of optional capabilities to
    // enumerate, so "all capabilities wired" would over-claim: an optional key
    // the launcher never mentioned was never examined.
    detail:
      missing.length === 0
        ? optionalAbsent.length === 0
          ? `required capabilities verified: ${inputs.requiredCapabilities.join(", ")}`
          : `required verified; optional reported absent: ${optionalAbsent.join(", ")}`
        : `required missing: ${missing.join(", ")}`,
  });

  const storage = await inputs.storageOk();
  checks.push({ name: "source_blob_storage", ok: storage.ok, detail: storage.detail });

  // Sessions bound is a FACT to report, not a readiness gate: the service is
  // ready to accept a context request before either agent has captured.
  let bound = 0;
  if (dbOk) {
    try {
      const res = await inputs.pool.query<{ n: string }>(
        "SELECT count(DISTINCT session_id)::text AS n FROM session_snapshots WHERE project_id = $1",
        [inputs.projectId],
      );
      bound = Number(res.rows[0]?.n ?? "0");
    } catch {
      bound = 0;
    }
  }
  checks.push({
    name: "bound_sessions",
    ok: true,
    detail: `${String(bound)} of ${String(inputs.bindings.length)} bound session(s) have admitted source`,
  });

  const scheduler = inputs.scheduler.currentState();
  const unhealthy = ["ownership_lost", "degraded", "draining", "stopped"];
  checks.push({
    name: "scheduler",
    ok: !unhealthy.includes(scheduler.state),
    detail:
      scheduler.problems.length === 0
        ? `state ${scheduler.state}`
        : `state ${scheduler.state}: ${scheduler.problems.map((p) => p.code).join(", ")}`,
  });

  // Every required fact gates the answer, including the scheduler. Previously
  // the scheduler check could read false while the state stayed "ready",
  // because only the hard-fact list was consulted.
  const hard = [
    "database",
    "migrations",
    "bootstrap",
    "worker_ownership",
    "source_blob_storage",
    "scheduler",
  ];
  const hardOk = checks.filter((c) => hard.includes(c.name)).every((c) => c.ok);
  const capabilitiesOk = missing.length === 0;

  // setup_required is DISTINCT: the service is correctly configured, owns the
  // project and is operationally sound, but a capability the workflow needs is
  // not wired, so it cannot verify anything yet. Not "ready" for this workflow.
  //
  // This says nothing about context: an unconfigured check profile leaves
  // canStart and the context hashes exactly as the shared policy computes them
  // (R13). Readiness never rewrites them to hide its own gaps.
  const state = !hardOk ? "not_ready" : capabilitiesOk ? "ready" : "setup_required";
  return { ready: state === "ready", state, checks };
}
