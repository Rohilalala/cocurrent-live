/**
 * Bounded subprocess supervision for the verification runner.
 *
 * This is a PREPARATORY host-execution primitive. It is invoked only by trusted
 * runner code with a fully specified command; it is NOT a participant-facing
 * command API, and it is NOT a sandbox. Bounding a host process says nothing
 * about candidate isolation, which remains container work.
 *
 * It may later be used to launch the Docker CLI. Killing a Docker CLI process
 * is not cancellation of a container, and nothing here should be read as that.
 *
 * Node builtins only. No dependency, no shell, no ambient environment.
 */
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Why the invocation stopped. Local process lifecycle ONLY.
 *
 * These are deliberately not the shared candidate outcomes
 * (passed / failed / incomplete / superseded) and must never be mapped onto
 * them here: a process that exited 0 has not thereby satisfied any acceptance
 * criterion, and a process killed for flooding is not a "failed check".
 */
export type TerminationReason =
  | 'exited'          // the child ran to completion on its own
  | 'spawn_failed'    // the child never started
  | 'not_started'     // cancellation arrived before spawn
  | 'cancelled'       // an AbortSignal fired while the child was running
  | 'timeout'         // the deadline elapsed
  | 'output_limit';   // retained output would have exceeded the cap

export interface RunProcessOptions {
  /** Absolute path to the executable. Never a shell command string. */
  readonly executable: string;
  /** Argument vector, passed verbatim with shell:false. */
  readonly argv: readonly string[];
  /** Absolute path to an existing directory. */
  readonly cwd: string;
  /** The COMPLETE child environment. Ambient process.env is never merged in. */
  readonly env: Readonly<Record<string, string>>;
  /** Wall-clock budget from spawn to child termination. */
  readonly timeoutMs: number;
  /** How long SIGTERM is given before SIGKILL escalation. */
  readonly graceMs: number;
  /**
   * Bounded wait for stdio to close AFTER the leader has exited.
   *
   * A process that escaped the owned group can still hold the inherited pipe
   * open, so `close` alone is not a bound. When this elapses the owned pipe
   * handles are destroyed and the invocation settles with
   * `output.pipesSettled: false`.
   */
  readonly pipeSettleMs: number;
  /**
   * Bounded budget for CONFIRMING that the owned process group is gone.
   * Signal delivery is not reaping: a group can still be present microseconds
   * after a successful SIGKILL and gone shortly after.
   */
  readonly cleanupConfirmMs: number;
  /** Combined stdout+stderr byte cap on RETAINED output. */
  readonly maxOutputBytes: number;
  /** Optional trusted cancellation source. */
  readonly signal?: AbortSignal;
}

export interface OutputCapture {
  /** Retained bytes, always within maxOutputBytes combined. */
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** Bytes actually retained across both streams. */
  readonly retainedBytes: number;
  /** Bytes observed across both streams, including those dropped. */
  readonly observedBytes: number;
  /** True when observedBytes exceeded what was retained. */
  readonly truncated: boolean;
  /**
   * True when stdio closed on its own. False when the pipe-settlement deadline
   * elapsed and the owned handles were destroyed, which means output may be
   * incomplete because something outside the owned group still held the pipe.
   */
  readonly pipesSettled: boolean;
}

export interface CleanupFact {
  /** A group signal was actually delivered by this invocation. */
  readonly groupSignalled: boolean;
  /** SIGTERM was ignored, so SIGKILL was sent after the grace. */
  readonly escalatedToKill: boolean;
  /** The owned group was established as gone within cleanupConfirmMs. */
  readonly confirmedGone: boolean;
  /**
   * True when the owned group could not be established as gone within its
   * bounded budget. A failed cleanup is reported as a fact; it is never
   * reported as a clean completion and never leaves the promise pending.
   */
  readonly failed: boolean;
  /** Milliseconds spent confirming group disappearance. */
  readonly confirmMs: number;
  readonly detail: string | null;
}

export interface ProcessResult {
  /** False when nothing was launched (pre-abort, validation, spawn failure). */
  readonly started: boolean;
  /** The child's ACTUAL exit code, or null when it did not exit normally. */
  readonly exitCode: number | null;
  /** The ACTUAL delivering signal, or null. Never synthesised. */
  readonly signal: NodeJS.Signals | null;
  /** Monotonic duration measured with hrtime, not wall clock. */
  readonly durationMs: number;
  readonly terminationReason: TerminationReason;
  readonly output: OutputCapture;
  readonly cleanup: CleanupFact;
  /** Present only for spawn_failed. */
  readonly spawnError: string | null;
  /** The process group this invocation owned, for test attribution. */
  readonly pid: number | null;
  /**
   * True when the leader's own exit was observed. A leader can exit while an
   * escaped process still holds the inherited pipe, so this is tracked
   * separately from settlement.
   */
  readonly leaderExited: boolean;
}

export class SupervisorUsageError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SupervisorUsageError';
    this.code = code;
  }
}

/** setTimeout coerces anything above this to 1ms, so it is a hard input bound. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Only platforms where a POSIX process group can be created and signalled. */
const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'linux'];

/**
 * Variables the OS adds to a child regardless of the environment supplied.
 *
 * Measured, not assumed: on darwin a child spawned with `env: {}` still reports
 * `__CF_USER_TEXT_ENCODING`, which CoreFoundation injects in the child itself.
 * It is NOT copied from the parent by this module. The guarantee here is
 * therefore precise: no ambient variable of the CALLING process is propagated.
 * It is not the stronger claim that the child's environment is byte-for-byte
 * exactly what was passed.
 */
export const PLATFORM_INJECTED_ENV_KEYS: readonly string[] =
  process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];

function assertUsable(options: RunProcessOptions): void {
  if (!SUPPORTED_PLATFORMS.includes(process.platform)) {
    throw new SupervisorUsageError(
      'unsupported_platform',
      `process-group supervision is unsupported on ${process.platform}; POSIX only in this slice`,
    );
  }
  if (!isAbsolute(options.executable)) {
    throw new SupervisorUsageError('executable_not_absolute', `executable must be absolute: ${options.executable}`);
  }
  if (!isAbsolute(options.cwd)) {
    throw new SupervisorUsageError('cwd_not_absolute', `cwd must be absolute: ${options.cwd}`);
  }
  let cwdStat: ReturnType<typeof statSync>;
  try {
    cwdStat = statSync(options.cwd);
  } catch {
    throw new SupervisorUsageError('cwd_missing', `cwd does not exist: ${options.cwd}`);
  }
  if (!cwdStat.isDirectory()) {
    throw new SupervisorUsageError('cwd_not_directory', `cwd is not a directory: ${options.cwd}`);
  }
  // Every value that reaches setTimeout must fit a 32-bit signed integer.
  // Node silently coerces anything larger to 1ms with only a warning, which
  // turns a nominally huge timeout into an immediate kill. Reject the input;
  // never clamp it, because clamping would substitute a bound the caller did
  // not ask for and hide the mistake.
  for (const timer of ['timeoutMs', 'graceMs', 'pipeSettleMs', 'cleanupConfirmMs'] as const) {
    const value = options[timer];
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
      throw new SupervisorUsageError(
        'invalid_timer_range',
        `${timer} must be a safe integer in [1, ${MAX_TIMER_MS}] milliseconds, got ${String(value)}`,
      );
    }
  }
  if (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes < 1) {
    throw new SupervisorUsageError(
      'invalid_bound',
      `maxOutputBytes must be a positive safe integer, got ${String(options.maxOutputBytes)}`,
    );
  }
}

/**
 * Confirm the owned group has actually gone, within a bounded budget.
 * A successful signal is delivery, not reaping, so a single immediate probe
 * reports a false failure. Only a genuinely expired budget is a failure.
 */
async function confirmGroupGone(pid: number, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (groupIsGone(pid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(Math.min(10, Math.max(1, deadline - Date.now())));
  }
}

/** Accumulates raw bytes up to a shared cap, never decoding a partial chunk. */
class BoundedSink {
  private readonly chunks: Buffer[] = [];
  private retained = 0;
  private observed = 0;
  private readonly budget: () => number;

  // Explicit field assignment: TypeScript parameter properties are not
  // erasable syntax and Node's strip-only mode rejects them.
  constructor(budget: () => number) {
    this.budget = budget;
  }

  /** @returns true when this chunk pushed the invocation past its cap. */
  public write(chunk: Buffer): boolean {
    this.observed += chunk.byteLength;
    const room = this.budget();
    if (room <= 0) return true;
    if (chunk.byteLength <= room) {
      // Buffers are retained verbatim. Decoding here would corrupt a multibyte
      // sequence split across an arbitrary chunk boundary.
      this.chunks.push(chunk);
      this.retained += chunk.byteLength;
      return false;
    }
    this.chunks.push(chunk.subarray(0, room));
    this.retained += room;
    return true;
  }

  public get retainedBytes(): number { return this.retained; }
  public get observedBytes(): number { return this.observed; }
  public collect(): Buffer { return Buffer.concat(this.chunks); }
}

/** True when the process group is gone. */
function groupIsGone(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Run one bounded child process in its own POSIX process group.
 *
 * Resolves EXACTLY once. A successful spawn, a stdout EOF or a delivered
 * SIGTERM are none of them completion.
 *
 * TOTAL DEADLINE. Settlement is bounded even when something outside the owned
 * group holds the inherited pipe open, so the worst case is approximately:
 *
 *     timeoutMs + graceMs + pipeSettleMs + cleanupConfirmMs
 *
 * The grace is spent ONCE. If SIGTERM was already delivered during shutdown,
 * only the unspent remainder is honoured after the leader settles, measured
 * monotonically from that SIGTERM; it is never restarted and never skipped.
 *
 * plus scheduling slack. Every component is validated to a 32-bit timer range,
 * so no component can silently become 1ms. These are Node timers on a single
 * event loop: they are not real-time guarantees, and a blocked event loop or a
 * heavily loaded host defers them. The confirmation budget is consumed by ~10ms
 * polls, so its resolution is coarse by design.
 *
 * NOT CONTAINMENT. A process that escapes the owned group is neither signalled
 * nor claimed to be contained. It may keep its own copy of the inherited
 * descriptor after this invocation detaches its handles; that is reported as
 * `output.pipesSettled: false` and the captured output may be incomplete.
 */
export async function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
  // Uniform contract: this function NEVER throws synchronously. A usage error
  // rejects the returned promise, so a trusted caller has exactly one failure
  // channel to handle rather than two.
  assertUsable(options);

  const startedAt = process.hrtime.bigint();
  const elapsedMs = (): number => Number(process.hrtime.bigint() - startedAt) / 1e6;

  const notStarted = (reason: TerminationReason, spawnError: string | null): ProcessResult => ({
    started: false,
    exitCode: null,
    signal: null,
    durationMs: elapsedMs(),
    terminationReason: reason,
    output: {
      stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), retainedBytes: 0,
      observedBytes: 0, truncated: false, pipesSettled: true,
    },
    cleanup: {
      groupSignalled: false, escalatedToKill: false, confirmedGone: true,
      failed: false, confirmMs: 0, detail: null,
    },
    spawnError,
    pid: null,
    leaderExited: false,
  });

  // Cancellation before spawn launches nothing at all.
  if (options.signal?.aborted === true) return notStarted('not_started', null);

  // detached:true gives the child its own process group whose id is its pid,
  // so this invocation can signal exactly the processes it created and nothing
  // else. Arbitrary caller-supplied pids are never signalled.
  const child = spawn(options.executable, [...options.argv], {
    cwd: options.cwd,
    env: { ...options.env },
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let retainedTotal = 0;
  const budget = (): number => options.maxOutputBytes - retainedTotal;
  const stdout = new BoundedSink(budget);
  const stderr = new BoundedSink(budget);

  let shutdownCause: TerminationReason | null = null;
  let groupSignalled = false;
  /** Monotonic instant SIGTERM was delivered, so remaining grace can be computed. */
  let termSentAt: bigint | null = null;
  let escalatedToKill = false;
  let cleanupDetail: string | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let deadlineTimer: NodeJS.Timeout | null = null;
  const pid = child.pid ?? null;

  /** Signal the owned group only. First observed cause wins. */
  const beginShutdown = (cause: TerminationReason): void => {
    if (shutdownCause !== null) return;
    shutdownCause = cause;
    if (pid === null) return;
    try {
      process.kill(-pid, 'SIGTERM');
      groupSignalled = true;
      termSentAt = process.hrtime.bigint();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ESRCH simply means the group already left; that is not a failure.
      if (code !== 'ESRCH') cleanupDetail = `SIGTERM failed: ${code ?? String(error)}`;
      return;
    }
    killTimer = setTimeout(() => {
      if (pid === null || groupIsGone(pid)) return;
      try {
        process.kill(-pid, 'SIGKILL');
        escalatedToKill = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH') cleanupDetail = `SIGKILL failed: ${code ?? String(error)}`;
      }
    }, options.graceMs);
  };

  const onAbort = (): void => beginShutdown('cancelled');
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const onChunk = (sink: BoundedSink) => (chunk: Buffer): void => {
    const before = sink.retainedBytes;
    const overflowed = sink.write(chunk);
    retainedTotal += sink.retainedBytes - before;
    if (overflowed) beginShutdown('output_limit');
  };
  child.stdout.on('data', onChunk(stdout));
  child.stderr.on('data', onChunk(stderr));

  // A REFERENCED deadline: the process must not exit while a child is bounded.
  deadlineTimer = setTimeout(() => beginShutdown('timeout'), options.timeoutMs);

  let leaderExited = false;
  let leaderCode: number | null = null;
  let leaderSignal: NodeJS.Signals | null = null;
  let pipesSettled = true;
  let pipeTimer: NodeJS.Timeout | null = null;

  // Settlement is bounded INDEPENDENTLY of 'close'. 'close' waits for stdio to
  // end, and a process that escaped the owned group can hold the inherited pipe
  // open for as long as it likes, so waiting only on 'close' is unbounded. The
  // leader's own exit is tracked separately, and once it is seen the invocation
  // gives stdio a bounded window to finish before detaching its own handles.
  const spawnFailure = await new Promise<string | null>((resolve) => {
    let done = false;
    const finish = (value: string | null): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    child.once('error', (error: Error) => finish(error.message));
    child.once('exit', (code, signal) => {
      leaderExited = true;
      leaderCode = code;
      leaderSignal = signal;
      pipeTimer = setTimeout(() => {
        // The leader is gone but something still holds the pipe. Settle with
        // explicit evidence rather than waiting on a process we do not own.
        pipesSettled = false;
        finish(null);
      }, options.pipeSettleMs);
    });
    // 'close' means stdio actually ended, so the captured output is complete.
    child.once('close', (code, signal) => {
      if (!leaderExited) {
        leaderExited = true;
        leaderCode = code;
        leaderSignal = signal;
      }
      pipesSettled = true;
      finish(null);
    });
  });

  // Listeners and timers are removed on every path, so no stale timer can
  // affect a later invocation and no handle is left dangling.
  options.signal?.removeEventListener('abort', onAbort);
  child.stdout.removeAllListeners('data');
  child.stderr.removeAllListeners('data');
  if (deadlineTimer !== null) clearTimeout(deadlineTimer);
  if (killTimer !== null) clearTimeout(killTimer);
  if (pipeTimer !== null) clearTimeout(pipeTimer);

  if (spawnFailure !== null) return notStarted('spawn_failed', spawnFailure);

  // The leader has gone, but a descendant may still hold the group. Attempt
  // cleanup, then CONFIRM disappearance within a bounded budget: a successful
  // SIGKILL is delivery, not reaping, so probing once immediately reports a
  // false failure. Only an expired budget is a real failure.
  let cleanupFailed = false;
  let confirmedGone = true;
  let confirmMs = 0;
  if (pid !== null) {
    const confirmStart = process.hrtime.bigint();
    if (!groupIsGone(pid)) {
      // A leader can exit normally and still leave same-group descendants
      // behind. They get the same courtesy as a shutdown path: SIGTERM first,
      // a bounded grace, then SIGKILL. Going straight to SIGKILL would deny a
      // descendant any chance to clean up after itself.
      if (!groupSignalled) {
        try {
          process.kill(-pid, 'SIGTERM');
          groupSignalled = true;
          termSentAt = process.hrtime.bigint();
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH') cleanupDetail = `leftover SIGTERM failed: ${code ?? String(error)}`;
        }
        // Bounded: at most graceMs, and it exits early once the group is gone.
        await confirmGroupGone(pid, options.graceMs);
      } else if (termSentAt !== null) {
        // A SIGTERM was already delivered during shutdown, and its grace timer
        // was cleared when the leader settled. The REMAINING grace still belongs
        // to the surviving group: a descendant that is handling SIGTERM must not
        // lose the rest of its budget merely because its leader exited first.
        // Measured monotonically from the actual SIGTERM, so the grace is
        // neither restarted from zero nor skipped.
        const elapsedSinceTerm = Number(process.hrtime.bigint() - termSentAt) / 1e6;
        const remainingGraceMs = Math.ceil(options.graceMs - elapsedSinceTerm);
        if (remainingGraceMs > 0) {
          await confirmGroupGone(pid, Math.min(remainingGraceMs, options.graceMs));
        }
      }
      if (!groupIsGone(pid)) {
        try {
          process.kill(-pid, 'SIGKILL');
          groupSignalled = true;
          // Escalation means a SIGKILL that FOLLOWED a SIGTERM. It is not set
          // when no polite signal was ever sent.
          escalatedToKill = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH') cleanupDetail = `final SIGKILL failed: ${code ?? String(error)}`;
        }
      }
      confirmedGone = await confirmGroupGone(pid, options.cleanupConfirmMs);
      if (!confirmedGone) {
        cleanupFailed = true;
        cleanupDetail = cleanupDetail
          ?? `owned process group ${pid} still present after SIGKILL and ${options.cleanupConfirmMs}ms confirmation`;
      }
    }
    confirmMs = Number(process.hrtime.bigint() - confirmStart) / 1e6;
  }

  // Only AFTER the owned-group cleanup attempt: detach this invocation's own
  // pipe handles. Nothing outside the owned group is signalled, and no claim is
  // made about containing an escaped process; it may still hold its own copy of
  // the inherited descriptor. That is recorded as pipesSettled: false.
  if (!pipesSettled) {
    child.stdout.destroy();
    child.stderr.destroy();
    if (cleanupDetail === null) {
      cleanupDetail = `stdio did not close within ${options.pipeSettleMs}ms; owned pipe handles detached`;
    }
  }

  return {
    started: true,
    // The ACTUAL observed exit code and signal are preserved even when a
    // cancellation or timeout raced with a normal exit. No exit code is ever
    // invented, and 137 is never synthesised from a SIGKILL.
    exitCode: leaderCode,
    signal: leaderSignal,
    durationMs: elapsedMs(),
    terminationReason: shutdownCause ?? 'exited',
    output: {
      stdout: stdout.collect(),
      stderr: stderr.collect(),
      retainedBytes: stdout.retainedBytes + stderr.retainedBytes,
      observedBytes: stdout.observedBytes + stderr.observedBytes,
      truncated: stdout.observedBytes + stderr.observedBytes > stdout.retainedBytes + stderr.retainedBytes,
      pipesSettled,
    },
    cleanup: { groupSignalled, escalatedToKill, confirmedGone, failed: cleanupFailed, confirmMs, detail: cleanupDetail },
    spawnError: null,
    pid,
    leaderExited,
  };
}
