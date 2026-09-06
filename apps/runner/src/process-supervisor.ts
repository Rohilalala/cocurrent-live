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
}

export interface CleanupFact {
  /** A group signal was actually delivered by this invocation. */
  readonly groupSignalled: boolean;
  /** SIGTERM was ignored, so SIGKILL was sent after the grace. */
  readonly escalatedToKill: boolean;
  /**
   * True when the owned group could not be established as gone. A failed
   * cleanup is reported as a fact; it is never reported as a clean completion
   * and never leaves the promise pending.
   */
  readonly failed: boolean;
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
}

export class SupervisorUsageError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SupervisorUsageError';
    this.code = code;
  }
}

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
  for (const bound of ['timeoutMs', 'graceMs', 'maxOutputBytes'] as const) {
    const value = options[bound];
    if (!Number.isInteger(value) || value <= 0) {
      throw new SupervisorUsageError('invalid_bound', `${bound} must be a positive integer, got ${String(value)}`);
    }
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
 * Resolves EXACTLY once, after the child has terminated and its stdio has
 * closed. A successful spawn, a stdout EOF or a delivered SIGTERM are none of
 * them completion.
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
    output: { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), retainedBytes: 0, observedBytes: 0, truncated: false },
    cleanup: { groupSignalled: false, escalatedToKill: false, failed: false, detail: null },
    spawnError,
    pid: null,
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

  const settlement = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: string | null }>(
    (resolve) => {
      let done = false;
      const finish = (value: { code: number | null; signal: NodeJS.Signals | null; spawnError: string | null }): void => {
        if (done) return;
        done = true;
        resolve(value);
      };
      // 'error' means the child never ran.
      child.once('error', (error: Error) => finish({ code: null, signal: null, spawnError: error.message }));
      // 'close' fires after termination AND stdio teardown, which is the only
      // point at which the captured output is known to be complete.
      child.once('close', (code, signal) => finish({ code, signal, spawnError: null }));
    },
  );

  // Listeners and timers are removed on every path, so no stale timer can
  // affect a later invocation and no handle is left dangling.
  options.signal?.removeEventListener('abort', onAbort);
  child.stdout.removeAllListeners('data');
  child.stderr.removeAllListeners('data');
  if (deadlineTimer !== null) clearTimeout(deadlineTimer);
  if (killTimer !== null) clearTimeout(killTimer);

  if (settlement.spawnError !== null) {
    return notStarted('spawn_failed', settlement.spawnError);
  }

  // The leader has gone, but a descendant may still hold the group. Establish
  // that the group this invocation created is actually gone; if it is not,
  // report a failed-cleanup FACT rather than a clean completion.
  let cleanupFailed = false;
  if (pid !== null && !groupIsGone(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
      groupSignalled = true;
      escalatedToKill = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH') cleanupDetail = `final SIGKILL failed: ${code ?? String(error)}`;
    }
    if (!groupIsGone(pid)) {
      cleanupFailed = true;
      cleanupDetail = cleanupDetail ?? `process group ${pid} still present after SIGKILL`;
    }
  }

  return {
    started: true,
    // The ACTUAL observed exit code and signal are preserved even when a
    // cancellation or timeout raced with a normal exit. No exit code is ever
    // invented, and 137 is never synthesised from a SIGKILL.
    exitCode: settlement.code,
    signal: settlement.signal,
    durationMs: elapsedMs(),
    terminationReason: shutdownCause ?? 'exited',
    output: {
      stdout: stdout.collect(),
      stderr: stderr.collect(),
      retainedBytes: stdout.retainedBytes + stderr.retainedBytes,
      observedBytes: stdout.observedBytes + stderr.observedBytes,
      truncated: stdout.observedBytes + stderr.observedBytes > stdout.retainedBytes + stderr.retainedBytes,
    },
    cleanup: { groupSignalled, escalatedToKill, failed: cleanupFailed, detail: cleanupDetail },
    spawnError: null,
    pid,
  };
}
