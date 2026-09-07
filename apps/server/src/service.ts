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
}

export type ServiceState =
  | "starting"
  | "idle"
  | "scheduling"
  | "retrying"
  | "degraded"
  | "ownership_lost"
  | "draining"
  | "stopped";

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class ServiceScheduler {
  private readonly o: ServiceSchedulerOptions;
  private state: ServiceState = "starting";
  private lastProblems: readonly BoundaryProblem[] = [];
  private consecutiveFailures = 0;
  private chain: Promise<void> = Promise.resolve();
  private stopping = false;
  private readonly abort = new AbortController();
  /** Set when a cycle is requested while one is already running. */
  private requested = false;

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
      this.abort.abort();
      this.emit("ownership", { state: this.state, reason: this.lastProblems[0]?.detail });
    });
  }

  /** Passed to runners so aborting ownership aborts bounded execution. */
  get signal(): AbortSignal {
    return this.abort.signal;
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
    this.chain = this.chain.then(() => this.drain(reason)).catch(() => undefined);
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
      if (this.stopping) return;
      // Ownership is re-checked every cycle. A process that lost the lock must
      // not schedule, however healthy it looks locally.
      if (!this.o.ownership.held()) {
        this.state = "ownership_lost";
        return;
      }

      this.state = "scheduling";
      this.emit("scheduling", { reason, attempt });

      const prepared = await this.o.runtime.prepareCurrent();
      if (!prepared.ok) {
        // Not an error: usually "no complete participant set yet".
        this.state = "idle";
        this.lastProblems = prepared.problems;
        this.emit("idle", { reason, problems: prepared.problems.map((p) => p.code) });
        return;
      }

      const executed = await this.o.runtime.runCurrent();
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
    this.emit("draining", { abortInFlight: opts.abortInFlight === true });
    if (opts.abortInFlight === true) this.abort.abort();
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
  /** Directory the launcher stages captured blobs into. */
  readonly blobRootExists: () => boolean;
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

  // Capabilities. Absent ones are named; nothing is substituted.
  const absent = Object.entries(inputs.capabilities)
    .filter(([, present]) => !present)
    .map(([name]) => name);
  const missing = absent.filter((name) => inputs.requiredCapabilities.includes(name));
  const optionalAbsent = absent.filter((name) => !inputs.requiredCapabilities.includes(name));
  checks.push({
    name: "capabilities",
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? optionalAbsent.length === 0
          ? "all capabilities wired"
          : `required wired; optional absent: ${optionalAbsent.join(", ")}`
        : `required missing: ${missing.join(", ")}`,
  });

  const blobs = inputs.blobRootExists();
  checks.push({
    name: "source_blob_storage",
    ok: blobs,
    detail: blobs ? "capture/blob root present and writable" : "capture/blob root is absent",
  });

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
  checks.push({
    name: "scheduler",
    ok: scheduler.state !== "ownership_lost" && scheduler.state !== "degraded",
    detail:
      scheduler.problems.length === 0
        ? `state ${scheduler.state}`
        : `state ${scheduler.state}: ${scheduler.problems.map((p) => p.code).join(", ")}`,
  });

  const hard = ["database", "migrations", "bootstrap", "worker_ownership", "source_blob_storage"];
  const hardOk = checks.filter((c) => hard.includes(c.name)).every((c) => c.ok);
  const capabilitiesOk = missing.length === 0;

  // setup_required is DISTINCT: the service is correctly configured and owns the
  // project, but a capability the workflow needs is not wired, so it cannot
  // verify anything yet. That is not "ready" for this workflow.
  const state = !hardOk ? "not_ready" : capabilitiesOk ? "ready" : "setup_required";
  return { ready: state === "ready", state, checks };
}
