// Bounded, sanitized Git subprocess helper for the companion capture proof.
// Argument arrays only, no shell, explicit timeout and output cap.
import { execFile, execFileSync } from 'node:child_process';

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
    // Nothing a repository configures runs, whatever the command: no file monitor, no hook, and no
    // fetch of a missing object (a partial clone would start its transport).
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath',
    GIT_CONFIG_VALUE_1: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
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

// ---------------------------------------------------------------------------
// Batched object reads.
//
// One `git cat-file blob` spawn per path made capture cost ~10ms per tracked
// file, almost all of it fork/exec rather than work. These helpers read many
// objects per spawn over Git's batch protocol.
//
// The batch protocol is BINARY, so it is parsed by byte offset and never by
// splitting decoded text: object content may contain LF and invalid UTF-8, and
// a text split would corrupt exactly the bytes a digest is computed from.
//
//   --batch        <oid> SP <type> SP <size> LF <size bytes> LF
//   --batch-check  <oid> SP <type> SP <size> LF
//   absent object  <input> SP missing LF        (also `ambiguous`)
// ---------------------------------------------------------------------------

/** Objects per spawn, and the content budget that bounds one spawn's stdout. */
export const GIT_BATCH_MAX_OIDS = 4096;
export const GIT_BATCH_MAX_CHUNK_BYTES = 8 * 1024 * 1024;

const LF = 0x0a;

/**
 * Parse one batch stream.
 *
 * @param {Buffer} buffer raw stdout
 * @param {boolean} withContent true for `--batch`, false for `--batch-check`
 * @returns {Map<string, {type: string, size: number, bytes: Buffer|null}>}
 */
function parseBatchStream(buffer, withContent) {
  const out = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const lf = buffer.indexOf(LF, offset);
    if (lf === -1) throw new GitError(['cat-file'], null, 'truncated batch header');
    const header = buffer.toString('utf8', offset, lf);
    offset = lf + 1;

    const parts = header.split(' ');
    // An absent object is reported, not thrown: the caller decides whether a
    // missing baseline object is a refusal or simply not needed.
    if (parts.length < 3 || parts[1] === 'missing' || parts[1] === 'ambiguous') continue;

    const [oid, type, sizeText] = parts;
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new GitError(['cat-file'], null, `unparseable batch size ${sizeText}`);
    }
    if (!withContent) {
      out.set(oid, { type, size, bytes: null });
      continue;
    }
    const end = offset + size;
    if (end > buffer.length) throw new GitError(['cat-file'], null, 'truncated batch content');
    // A view, not a copy. The visitor consumes it before the next chunk runs,
    // so no object content is retained beyond the chunk that produced it.
    out.set(oid, { type, size, bytes: buffer.subarray(offset, end) });
    offset = end;
    if (buffer[offset] === LF) offset += 1;
  }
  return out;
}

function runBatch(cwd, oids, withContent) {
  const result = execFileSync('git', ['cat-file', withContent ? '--batch' : '--batch-check'], {
    cwd,
    env: gitEnv(),
    // A Buffer, not a string: with `encoding: 'buffer'` Node would try to encode
    // string input using an encoding named "buffer" and throw.
    input: Buffer.from(`${oids.join('\n')}\n`, 'utf8'),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT_BYTES,
    encoding: 'buffer',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return parseBatchStream(result, withContent);
}

/** Type and size for many objects in one spawn. Absent objects are omitted. */
export function gitBatchCheck(cwd, oids) {
  const out = new Map();
  const unique = [...new Set(oids)];
  for (let i = 0; i < unique.length; i += GIT_BATCH_MAX_OIDS) {
    for (const [oid, record] of runBatch(cwd, unique.slice(i, i + GIT_BATCH_MAX_OIDS), false)) {
      out.set(oid, record);
    }
  }
  return out;
}

/**
 * Stream content for many objects, in chunks bounded by BOTH object count and
 * total content bytes, so one spawn's stdout can never exceed the output cap.
 *
 * `onBlob` is invoked once per object and MUST consume the bytes it is given:
 * they are a view into that chunk's stdout and are not retained afterwards.
 * Returning content instead would hold every object in memory at once, which is
 * what a per-path read never did and a batch must not start doing.
 *
 * @param {Map<string, number>} sizeByOid sizes from gitBatchCheck
 * @param {(oid: string, bytes: Buffer) => void} onBlob
 * @returns {number} objects delivered
 */
export function gitBatchBlobs(cwd, sizeByOid, onBlob) {
  let delivered = 0;
  let chunk = [];
  let chunkBytes = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    for (const [oid, record] of runBatch(cwd, chunk, true)) {
      onBlob(oid, record.bytes);
      delivered += 1;
    }
    chunk = [];
    chunkBytes = 0;
  };
  for (const [oid, size] of sizeByOid) {
    // A single object larger than the chunk budget still gets its own spawn
    // rather than being skipped or silently truncated.
    if (chunk.length >= GIT_BATCH_MAX_OIDS || (chunkBytes + size > GIT_BATCH_MAX_CHUNK_BYTES && chunk.length > 0)) {
      flush();
    }
    chunk.push(oid);
    chunkBytes += size;
  }
  flush();
  return delivered;
}

/**
 * The same git, without holding the process: for the work a companion does between heartbeats.
 * `input` goes to stdin; an exit code outside `allowed` throws.
 */
export function gitAsync(cwd, args, { input, env, allowed = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd, env: gitEnv(env), timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES, encoding: 'buffer', windowsHide: true },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
        if (status !== null && allowed.includes(status)) resolve({ status, stdout });
        else reject(new GitError(args, status, stderr.length > 0 ? stderr : error.message));
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
