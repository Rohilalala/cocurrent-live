// Private Git assembly for the verification runner.
//
// Invariants enforced here (docs/VERIFICATION.md, docs/SNAPSHOTS.md):
//  - all writes go to a PRIVATE bare object store; the participant repository is
//    read from at most once (read-only local fetch of the baseline) and is never
//    given a new ref, index or working-tree write;
//  - each participant snapshot becomes a synthetic commit parented by B, built
//    through a private GIT_INDEX_FILE, never the participant's .git/index;
//  - assembly order is deterministic (ascending sessionId);
//  - a conflicting assembly returns a conflict result and NO usable tree.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { git, gitText } from './git.mjs';
import { manifestHash, sha256Hex } from './candidate.mjs';

const OID_RE = /^[a-f0-9]{40,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MODES = new Set(['100644', '100755']);
const MAX_BLOB_BYTES = 1 << 20; // pilot cap, docs/SNAPSHOTS.md

/** Reject anything that is not a safe, relative, POSIX project path. */
export function validatePath(p) {
  if (typeof p !== 'string' || p.length === 0) throw new TypeError('path must be a non-empty string');
  // Control characters are rejected outright: they break the `update-index
  // --index-info` record format and have no place in a project source path.
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new TypeError(`path contains a control character: ${JSON.stringify(p)}`);
  if (p.includes('\\')) throw new TypeError(`path contains backslash: ${p}`);
  if (p.startsWith('/')) throw new TypeError(`absolute path rejected: ${p}`);
  if (p.startsWith('-')) throw new TypeError(`option-like path rejected: ${p}`);
  const segments = p.split('/');
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') throw new TypeError(`unsafe path segment in: ${p}`);
  }
  if (segments[0] === '.git') throw new TypeError(`.git path rejected: ${p}`);
  return p;
}

/**
 * Validate a snapshot against the Snapshot wire contract and the supplied blob
 * bytes. Returns nothing; throws on the first violation.
 * @param {object} snapshot
 * @param {Map<string,Buffer>} blobs sha256 hex -> content
 */
export function validateSnapshot(snapshot, blobs) {
  if (snapshot.protocolVersion !== '0.2.0') {
    throw new TypeError(`unsupported protocolVersion: ${snapshot.protocolVersion}`);
  }
  if (!OID_RE.test(snapshot.baseCommit)) throw new TypeError('baseCommit is not a hex object id');
  if (!Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 1) {
    throw new TypeError('sequence must be an integer >= 1');
  }
  let previous = null;
  for (const file of snapshot.files) {
    validatePath(file.path);
    if (previous !== null && file.path <= previous) {
      throw new TypeError(`files must be sorted and unique; saw ${previous} then ${file.path}`);
    }
    previous = file.path;
    if (file.operation === 'delete') {
      if (file.sha256 !== null || file.size !== 0) throw new TypeError(`delete entry must be null/0: ${file.path}`);
      continue;
    }
    if (file.operation !== 'upsert') throw new TypeError(`unknown operation: ${file.operation}`);
    if (!MODES.has(file.mode)) throw new TypeError(`unsupported mode ${file.mode} for ${file.path}`);
    if (!SHA256_RE.test(file.sha256 ?? '')) throw new TypeError(`bad sha256 for ${file.path}`);
    const content = blobs.get(file.sha256);
    if (content === undefined) throw new TypeError(`blob missing for ${file.path} (${file.sha256})`);
    if (content.byteLength > MAX_BLOB_BYTES) throw new TypeError(`blob over pilot cap: ${file.path}`);
    if (content.byteLength !== file.size) {
      throw new TypeError(`declared size ${file.size} != actual ${content.byteLength} for ${file.path}`);
    }
    if (sha256Hex(content) !== file.sha256) throw new TypeError(`blob digest mismatch for ${file.path}`);
  }
  const computed = manifestHash(snapshot);
  if (computed !== snapshot.manifestHash) {
    throw new TypeError(`manifestHash mismatch: declared ${snapshot.manifestHash}, computed ${computed}`);
  }
}

/** Create an empty private bare object store. */
export function createPrivateStore(dir) {
  mkdirSync(dir, { recursive: true });
  const gitDir = path.resolve(dir);
  git(gitDir, ['init', '--bare', '-q', gitDir], { cwd: path.dirname(gitDir) });
  return gitDir;
}

/**
 * Read-only import of the epoch baseline into the private store.
 * `git fetch` over the local transport only reads the source repository; no ref,
 * index or working-tree write is made there.
 */
export function importBaseline(store, sourceRepoPath, ref, expectedCommit) {
  git(store, ['fetch', '--no-tags', '--quiet', '--no-write-fetch-head',
    '--', path.resolve(sourceRepoPath), `+${ref}:refs/private/baseline`]);
  const commit = gitText(store, ['rev-parse', 'refs/private/baseline^{commit}']);
  if (expectedCommit && commit !== expectedCommit) {
    throw new Error(`baseline_mismatch: store has ${commit}, snapshot declares ${expectedCommit}`);
  }
  return commit;
}

/**
 * Build one participant's synthetic commit from its complete overlay.
 * @returns {{sessionId:string, commit:string, tree:string, manifestHash:string}}
 */
export function writeSnapshotCommit(store, snapshot, blobs, indexFile) {
  validateSnapshot(snapshot, blobs);
  const base = snapshot.baseCommit;
  if (gitText(store, ['cat-file', '-t', base]) !== 'commit') {
    throw new Error(`baseline_mismatch: ${base} is not a commit in the private store`);
  }
  const opts = { indexFile };
  git(store, ['read-tree', base], opts);
  // One batched `--index-info` write. `--force-remove` and `--cacheinfo` both
  // demand a work tree, which a private bare object store deliberately has not.
  const records = snapshot.files.map((file) => {
    if (file.operation === 'delete') return `0 ${'0'.repeat(40)}\t${file.path}`;
    const oid = gitText(store, ['hash-object', '-w', '-t', 'blob', '--stdin'],
      { ...opts, input: blobs.get(file.sha256) });
    return `${file.mode} ${oid} 0\t${file.path}`;
  });
  if (records.length > 0) {
    git(store, ['update-index', '--index-info'], { ...opts, input: `${records.join('\n')}\n` });
  }
  const tree = gitText(store, ['write-tree'], opts);
  const commit = gitText(store, ['commit-tree', tree, '-p', base], {
    ...opts,
    input: `cocurrent snapshot ${snapshot.sessionId} seq ${snapshot.sequence}\n`,
  });
  return { sessionId: snapshot.sessionId, commit, tree, manifestHash: snapshot.manifestHash };
}

/** Parse `git merge-tree -z --write-tree` output. */
function parseMergeTree(stdout, status) {
  const fields = stdout.toString('utf8').split('\0');
  const tree = fields[0];
  if (status === 0) return { tree, conflicts: [], messages: [] };
  // conflicted file info records until the empty separator field
  let i = 1;
  const conflicts = new Set();
  for (; i < fields.length && fields[i] !== ''; i += 1) {
    const tab = fields[i].indexOf('\t');
    if (tab !== -1) conflicts.add(fields[i].slice(tab + 1));
  }
  i += 1;
  const messages = [];
  // informational records: <pathCount> <path...> <type> <message>
  while (i < fields.length && fields[i] !== '') {
    const count = Number.parseInt(fields[i], 10);
    if (!Number.isSafeInteger(count) || count < 0) break;
    i += 1 + count; // skip the paths
    const type = fields[i];
    const message = fields[i + 1];
    if (message === undefined) break;
    messages.push({ type, message: message.trim().slice(0, 500) });
    i += 2;
  }
  return { tree, conflicts: [...conflicts].sort(), messages: messages.slice(0, 20) };
}

/**
 * Assemble participant snapshot commits in deterministic sessionId order.
 * Each step merges the running aggregate with the next participant; the
 * aggregate commit keeps both parents so ancestry back to B is preserved and
 * later merge-base computation stays correct.
 *
 * @returns {{status:'assembled', tree:string, commit:string, order:string[]}
 *         | {status:'conflict', order:string[], failedAt:string,
 *            mergedSoFar:string[], conflicts:string[], messages:object[]}}
 */
export function assemble(store, snapshotCommits) {
  if (snapshotCommits.length === 0) throw new TypeError('assembly requires at least one snapshot');
  const ordered = [...snapshotCommits].sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  const order = ordered.map((s) => s.sessionId);
  let aggregate = ordered[0].commit;
  for (let i = 1; i < ordered.length; i += 1) {
    const next = ordered[i];
    const res = git(store, ['merge-tree', '-z', '--write-tree', aggregate, next.commit],
      { allowed: [0, 1] });
    const parsed = parseMergeTree(res.stdout, res.status);
    if (res.status === 1) {
      // Real Git conflict semantics preserved: no assembled tree is returned.
      return {
        status: 'conflict',
        order,
        failedAt: next.sessionId,
        mergedSoFar: order.slice(0, i),
        conflicts: parsed.conflicts,
        messages: parsed.messages,
      };
    }
    aggregate = gitText(store, ['commit-tree', parsed.tree, '-p', aggregate, '-p', next.commit], {
      input: `cocurrent assembly ${order.slice(0, i + 1).join('+')}\n`,
    });
  }
  return {
    status: 'assembled',
    tree: gitText(store, ['rev-parse', `${aggregate}^{tree}`]),
    commit: aggregate,
    order,
  };
}

/** Read a blob out of an assembled tree, for assertions on actual content. */
export function readAssembled(store, treeish, filePath) {
  validatePath(filePath);
  return git(store, ['cat-file', 'blob', `${treeish}:${filePath}`]).stdout;
}

/** List `<mode> <type> <oid>\t<path>` for an assembled tree. */
export function listTree(store, treeish) {
  return gitText(store, ['ls-tree', '-r', '--full-tree', treeish]).split('\n').filter(Boolean);
}
