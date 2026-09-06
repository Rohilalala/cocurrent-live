// Bounded, hook-free Git subprocess boundary for the private assembly runner.
// Every call is an argv array (never a shell string), runs against an explicit
// --git-dir, uses a sanitized environment, and is limited in time and output.
import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 1 << 20;

/** Environment with no user/system config, no hooks, no credential prompts. */
function safeEnv(indexFile) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_AUTHOR_NAME: 'Cocurrent Runner',
    GIT_AUTHOR_EMAIL: 'runner@cocurrent.invalid',
    GIT_COMMITTER_NAME: 'Cocurrent Runner',
    GIT_COMMITTER_EMAIL: 'runner@cocurrent.invalid',
    GIT_AUTHOR_DATE: '1700000000 +0000',
    GIT_COMMITTER_DATE: '1700000000 +0000',
  };
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  return env;
}

export class GitError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'GitError';
    this.detail = detail;
  }
}

/**
 * @param {string} gitDir absolute path to the PRIVATE object store
 * @param {string[]} args git arguments, already validated by the caller
 * @param {{input?:Buffer|string, allowed?:number[], timeoutMs?:number,
 *          maxBytes?:number, indexFile?:string, cwd?:string}} [opts]
 * @returns {{status:number, stdout:Buffer, stderr:string, argv:string[]}}
 */
export function git(gitDir, args, opts = {}) {
  const {
    input,
    allowed = [0],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    indexFile,
    cwd = gitDir,
  } = opts;
  // core.hooksPath is forced empty so source-controlled hooks never execute.
  const argv = ['--git-dir', gitDir, '-c', `core.hooksPath=${devNull}`, ...args];
  const res = spawnSync('git', argv, {
    cwd,
    env: safeEnv(indexFile),
    input,
    timeout: timeoutMs,
    maxBuffer: maxBytes,
    windowsHide: true,
  });
  if (res.error) {
    throw new GitError(`git ${args[0]} failed to run: ${res.error.code ?? res.error.message}`, {
      argv, signal: res.signal ?? null,
    });
  }
  if (res.signal) {
    throw new GitError(`git ${args[0]} killed by ${res.signal} (timeout ${timeoutMs}ms)`, { argv });
  }
  const stderr = res.stderr.toString('utf8').slice(0, 2000);
  if (!allowed.includes(res.status)) {
    throw new GitError(`git ${args[0]} exited ${res.status}`, { argv, stderr });
  }
  return { status: res.status, stdout: res.stdout, stderr, argv };
}

/** Convenience: run git and return trimmed stdout text. */
export function gitText(gitDir, args, opts = {}) {
  return git(gitDir, args, opts).stdout.toString('utf8').trim();
}

export function gitVersion() {
  const res = spawnSync('git', ['--version'], { env: safeEnv(), timeout: 5000, maxBuffer: 1 << 16 });
  return res.stdout.toString('utf8').trim();
}
