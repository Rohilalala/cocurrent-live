// Bounded, hook-free Git subprocess boundary for the private assembly runner.
// Every call is an argv array (never a shell string), runs against an explicit
// --git-dir, uses a sanitized environment, and is limited in time and output.
import { spawn, spawnSync } from 'node:child_process';
import { devNull } from 'node:os';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 1 << 20;

// No hooks, so none from the source ever runs. The two name protections are spelled out because
// Git's default for HFS is on for macOS only, and what is refused must not depend on the server.
const SETTINGS = ['-c', `core.hooksPath=${devNull}`, '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true'];

/** Environment with no user/system config, no hooks, no credential prompts. */
function safeEnv(indexFile) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0',
    // A partial clone would fetch a missing object by itself, running what its settings name.
    GIT_NO_LAZY_FETCH: '1',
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
  const argv = ['--git-dir', gitDir, ...SETTINGS, ...args];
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

/**
 * `git` for a call long enough to matter to an embedding server: the event loop keeps running and
 * an abort kills the child. No output is returned.
 */
export function gitAsync(gitDir, args, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const argv = ['--git-dir', gitDir, ...SETTINGS, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn('git', argv, {
      cwd: gitDir, env: safeEnv(), stdio: ['ignore', 'ignore', 'pipe'], timeout: timeoutMs,
      killSignal: 'SIGKILL', signal, windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 2000) stderr += chunk.toString('utf8'); });
    let failure = null;
    child.once('error', (error) => { failure = error; });
    child.once('close', (status, killed) => {
      if (status === 0 && failure === null) return resolve();
      reject(new GitError(`git ${args[0]} ${killed ? `killed by ${killed} (timeout ${timeoutMs}ms)` : `exited ${status}`}`,
        { argv, stderr }));
    });
  });
}

/** Convenience: run git and return trimmed stdout text. */
export function gitText(gitDir, args, opts = {}) {
  return git(gitDir, args, opts).stdout.toString('utf8').trim();
}

export function gitVersion() {
  const res = spawnSync('git', ['--version'], { env: safeEnv(), timeout: 5000, maxBuffer: 1 << 16 });
  return res.stdout.toString('utf8').trim();
}

// ---------------------------------------------------------------------------
// Batched object reads for the private store.
//
// One `git cat-file blob` spawn per materialized file made preparation cost a
// fork/exec per file. `--batch` reads many objects per spawn.
//
// The stream is BINARY and is parsed by byte offset, never by splitting decoded
// text: blob content may contain LF and invalid UTF-8, and a text split would
// corrupt the exact bytes that are about to be written and size-checked.
//
//   <oid> SP <type> SP <size> LF <size bytes> LF
//   <input> SP missing LF      for an absent object
//
// Results are delivered in INPUT ORDER, one per requested line, because two
// distinct paths may reference one object id and a map keyed by oid would
// collapse them.
// ---------------------------------------------------------------------------

export const GIT_BATCH_MAX_OIDS = 2048;
export const GIT_BATCH_MAX_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Per-object framing overhead: `<oid> SP <type> SP <size> LF` plus the trailing
 * LF after content. A 64-hex oid, the longest type name and a 20-digit size fit
 * well inside this, so it bounds the header without having to predict it.
 */
const BATCH_FRAMING_BYTES_PER_OBJECT = 128;

/** Entries delivered between progress yields inside one chunk. */
const BATCH_PROGRESS_INTERVAL = 32;

/**
 * Stream blob content for `requests` in order.
 *
 * @param {string} gitDir private store
 * @param {{oid:string, size:number}[]} requests in the order results are wanted
 * @param {(index:number, bytes:Buffer|null) => void} onBlob `null` when absent.
 *   The bytes are a view into the current chunk's stdout and MUST be consumed
 *   before returning; nothing is retained, so peak memory stays one chunk.
 *
 * This is a GENERATOR: it yields once after each chunk. A synchronous caller
 * drains it and behaves exactly as a plain loop; an interruptible caller awaits
 * the event loop and checks for cancellation at each yield. One implementation
 * therefore serves both, so the batching and its safety checks are never
 * duplicated between a sync and an async copy.
 *
 * @yields {number} entries completed so far
 */
export function* gitBatchBlobs(gitDir, requests, onBlob) {
  let index = 0;
  while (index < requests.length) {
    let end = index;
    let bytes = 0;
    // Bound each spawn by object count AND content bytes, so stdout can never
    // exceed the output cap. One oversize object still gets its own spawn.
    while (end < requests.length && end - index < GIT_BATCH_MAX_OIDS
           && (end === index || bytes + requests[end].size <= GIT_BATCH_MAX_CHUNK_BYTES)) {
      bytes += requests[end].size;
      end += 1;
    }
    const slice = requests.slice(index, end);
    // Size the output cap from the content THIS chunk actually holds, plus the
    // protocol's own framing, never from the batching target. The target is an
    // internal chunking decision; a caller whose limits permit a single object
    // larger than it must still get that object, and capping at the target
    // turned such a read into ENOBUFS after the destination already existed.
    const contentBytes = slice.reduce((sum, request) => sum + request.size, 0);
    const stdout = git(gitDir, ['cat-file', '--batch'], {
      input: Buffer.from(`${slice.map((r) => r.oid).join('\n')}\n`, 'utf8'),
      maxBytes: contentBytes + (slice.length * BATCH_FRAMING_BYTES_PER_OBJECT) + 4096,
    }).stdout;

    let offset = 0;
    for (let i = 0; i < slice.length; i += 1) {
      const lf = stdout.indexOf(0x0a, offset);
      if (lf === -1) throw new GitError('git cat-file --batch produced a truncated header', { index: index + i });
      const header = stdout.toString('utf8', offset, lf);
      offset = lf + 1;
      const parts = header.split(' ');
      if (parts.length < 3 || parts[1] === 'missing' || parts[1] === 'ambiguous') {
        onBlob(index + i, null);
        continue;
      }
      const size = Number(parts[2]);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new GitError(`git cat-file --batch reported an unparseable size ${parts[2]}`, { index: index + i });
      }
      const stop = offset + size;
      if (stop > stdout.length) {
        throw new GitError('git cat-file --batch produced truncated content', { index: index + i });
      }
      onBlob(index + i, stdout.subarray(offset, stop));
      offset = stop;
      if (stdout[offset] === 0x0a) offset += 1;
      // Yield WITHIN the chunk as well as between chunks. One chunk can hold
      // thousands of entries, so yielding only at chunk boundaries would leave
      // the whole fixture uninterruptible and prove nothing about progress.
      if ((i + 1) % BATCH_PROGRESS_INTERVAL === 0 && i + 1 < slice.length) yield index + i + 1;
    }
    index = end;
    yield index;
  }
}
