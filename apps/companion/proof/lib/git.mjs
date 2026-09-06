// Bounded, sanitized Git subprocess helper for the companion capture proof.
// Argument arrays only, no shell, explicit timeout and output cap.
import { execFileSync } from 'node:child_process';

export const GIT_TIMEOUT_MS = 20_000;
export const GIT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// Git inherits GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE from the environment, which
// would silently retarget a capture at the wrong repository. Build a minimal
// environment instead of filtering the caller's.
function gitEnv(extra) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/nonexistent',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  };
}

export class GitError extends Error {
  constructor(args, status, stderr) {
    super(`git ${args[0]} failed with status ${status}: ${String(stderr).slice(0, 500)}`);
    this.name = 'GitError';
    this.status = status;
  }
}

/**
 * Run git and return stdout as a Buffer. Throws on ANY non-zero exit: tolerating
 * specific exit codes is `gitTry`'s job, not this one's.
 */
export function gitBuffer(cwd, args, { env } = {}) {
  const result = execFileSync('git', args, {
    cwd,
    env: gitEnv(env),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT_BYTES,
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    // execFileSync throws on non-zero; gitTry catches to honour its `allowed`.
    windowsHide: true,
  });
  return result;
}

/** Run git, tolerate the exit codes in `allowed`, and return {status, stdout, stderr}. */
export function gitTry(cwd, args, { allowed = [0], env } = {}) {
  try {
    const stdout = gitBuffer(cwd, args, { env });
    return { status: 0, stdout, stderr: Buffer.alloc(0) };
  } catch (error) {
    const status = typeof error.status === 'number' ? error.status : null;
    if (status !== null && allowed.includes(status)) {
      return { status, stdout: error.stdout ?? Buffer.alloc(0), stderr: error.stderr ?? Buffer.alloc(0) };
    }
    throw new GitError(args, status, error.stderr ?? error.message);
  }
}

/** Run git and return trimmed stdout text. */
export function gitText(cwd, args, options) {
  return gitTry(cwd, args, options).stdout.toString('utf8').trim();
}

/** Split NUL-delimited git output into non-empty records. */
export function splitNul(buffer) {
  return buffer.toString('utf8').split('\0').filter((entry) => entry.length > 0);
}
