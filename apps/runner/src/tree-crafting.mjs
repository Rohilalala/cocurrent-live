// Craft literal and deliberately malformed Git trees for boundary tests.
//
// Trees are assembled as RAW records — `mode SP name NUL 20-byte binary sha1` —
// so a name can carry bytes that `git update-index` would sanitize away. Only
// fresh synthetic bare stores are ever written; no participant source is used.
import { execFileSync } from 'node:child_process';

const ENV = {
  PATH: process.env.PATH,
  HOME: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export function createBareStore(dir) {
  execFileSync('git', ['init', '--bare', '-q', dir], { env: ENV });
  return dir;
}

function run(store, args, input) {
  return execFileSync('git', ['--git-dir', store, ...args], { env: ENV, input, maxBuffer: 1 << 24 });
}

export function writeBlob(store, bytes) {
  return run(store, ['hash-object', '-w', '-t', 'blob', '--stdin'], bytes).toString('utf8').trim();
}

/** One raw tree record. `name` may be a string or a Buffer of raw bytes. */
export function treeRecord(mode, name, oidHex) {
  return Buffer.concat([
    Buffer.from(`${mode} `),
    Buffer.isBuffer(name) ? name : Buffer.from(name, 'utf8'),
    Buffer.from([0]),
    Buffer.from(oidHex, 'hex'),
  ]);
}

/**
 * Hash a tree from raw records.
 *
 * `literally` bypasses Git's own fsck. It is required for names Git refuses to
 * record at all, such as a `.git` subtree: without it Git answers
 * "object fails fsck: hasDotgit", which would make the materializer's own
 * guard untestable rather than proving it unreachable.
 */
export function writeTree(store, records, { literally = false } = {}) {
  const args = ['hash-object', '-w', '-t', 'tree'];
  if (literally) args.push('--literally');
  args.push('--stdin');
  return run(store, args, Buffer.concat(records)).toString('utf8').trim();
}

export const EMPTY_TREE = (store) => writeTree(store, []);
