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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git, gitAsync, gitText } from './git.mjs';
import { manifestHash, sha256Hex } from './candidate.mjs';
import { validateDefinition } from './schema.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_BLOB_BYTES = 1 << 20; // pilot cap, docs/SNAPSHOTS.md

// Runner-controlled job context, persisted inside the PRIVATE store only.
// This is the trusted baseline a snapshot must match; it is never derived from
// a participant-supplied value. It stands in for the resolved RunnerJob the
// server will eventually supply (see the interface note).
const CONTEXT_FILE = 'cocurrent-runner-context.json';

/**
 * PROVISIONAL path comparator. Repository-relative POSIX paths are ordered by
 * Unicode CODE POINT, which is what Python's `sorted()` and the shared
 * comparator do, and what the companion emits.
 *
 * JavaScript's `<` on strings compares UTF-16 code units instead. Those two
 * orders disagree whenever a BMP character above U+D7FF meets an astral one:
 * U+FFFD sorts BEFORE U+1F600 by code point, but AFTER it by code unit, because
 * the astral character is stored as the surrogate pair U+D83D U+DE00.
 *
 * UTF-8 byte order is identical to code-point order, so comparing the encoded
 * bytes is the whole rule. It is also the same byte sequence written into the
 * index record, so ordering and encoding cannot drift apart.
 *
 * Labelled provisional: replace with the approved shared comparator when the
 * shared validator is consumed under an explicit dependency dispatch.
 */
export function comparePathsByCodePoint(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export class AdmissionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AdmissionError';
    this.code = code;
  }
}

/** Reject anything that is not a safe, relative, POSIX project path. */
export function validatePath(p) {
  if (typeof p !== 'string' || p.length === 0) throw new TypeError('path must be a non-empty string');
  // Control characters are rejected outright: they break the `update-index
  // --index-info` record format and have no place in a project source path.
  // The control-character class is the whole point of this check, so the lint
  // rule against matching them is disabled here deliberately.
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new TypeError(`path contains a control character: ${JSON.stringify(p)}`);
  // An unpaired surrogate has no UTF-8 encoding: Buffer.from would replace it
  // with U+FFFD, silently renaming the file exactly as the quoting defect did,
  // and would also collapse two distinct paths onto one sort key.
  if (/[\uD800-\uDFFF]/.test(p.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))) {
    throw new TypeError(`path contains an unpaired surrogate: ${JSON.stringify(p)}`);
  }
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
 * Admit a snapshot at the runner boundary.
 *
 * Order matters: the COMPLETE shared schema is enforced first, then the
 * semantic checks the schema cannot express (path safety, ordering, blob
 * presence/size/digest, manifest hash). Nothing here writes to Git.
 *
 * @param {object} snapshot
 * @param {Map<string,Buffer>} blobs sha256 hex -> content
 */
export function validateSnapshot(snapshot, blobs) {
  // 1. Complete shared-contract shape, from the authoritative schema file.
  //    A hash-valid snapshot is not a schema-valid snapshot.
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new AdmissionError('schema_invalid', 'snapshot must be a JSON object');
  }
  const schemaErrors = validateDefinition('Snapshot', snapshot);
  if (schemaErrors.length > 0) {
    throw new AdmissionError('schema_invalid',
      `snapshot violates Snapshot schema: ${schemaErrors.slice(0, 5).join('; ')}`);
  }

  // 2. Semantics the JSON Schema deliberately cannot express.
  let previous = null;
  for (const file of snapshot.files) {
    validatePath(file.path);
    if (previous !== null) {
      const order = comparePathsByCodePoint(previous, file.path);
      // An invalid manifest is refused, never quietly reordered: its
      // manifestHash covers the array as sent, so sorting it here would
      // silently change the identity the participant signed.
      if (order === 0) {
        throw new TypeError(`duplicate file path in manifest: ${file.path}`);
      }
      if (order > 0) {
        throw new TypeError(
          'files must be sorted by Unicode code point and unique; ' +
          `saw ${previous} then ${file.path}`,
        );
      }
    }
    previous = file.path;
    if (file.operation === 'delete') {
      // The schema already constrains mode/sha256/size types and enums; this
      // pins the delete combination the schema alone would still allow.
      if (file.sha256 !== null || file.size !== 0) throw new TypeError(`delete entry must be null/0: ${file.path}`);
      continue;
    }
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
 * Pin the runner-controlled job context inside the PRIVATE store.
 * This is the authoritative baseline every snapshot is admitted against. It is
 * written by the runner from its job inputs, never from a participant snapshot.
 */
export function pinRunnerContext(store, { projectId = null, epochId = null, baseCommit }) {
  if (typeof baseCommit !== 'string' || !/^[a-f0-9]{40,64}$/.test(baseCommit)) {
    throw new AdmissionError('invalid_context', 'pinned baseCommit must be a hex object id');
  }
  writeFileSync(path.join(store, CONTEXT_FILE),
    `${JSON.stringify({ projectId, epochId, baseCommit }, null, 2)}\n`);
  return { projectId, epochId, baseCommit };
}

/** Read the pinned context. Absence is a refusal, never a default. */
export function readRunnerContext(store) {
  let raw;
  try {
    raw = readFileSync(path.join(store, CONTEXT_FILE), 'utf8');
  } catch {
    throw new AdmissionError('no_runner_context',
      'no pinned baseline for this store; import or pin the epoch baseline before admitting snapshots');
  }
  return JSON.parse(raw);
}

/**
 * Read-only import of the epoch baseline into the private store, then PIN it.
 * `git fetch` over the local transport only reads the source repository; no ref,
 * index or working-tree write is made there.
 *
 * `expectedCommit` is the runner's own job input. Pinning it here is what
 * connects import verification to snapshot admission: without the pin, any
 * commit that happens to be reachable (every ancestor of B arrives with it)
 * would look equally acceptable later.
 */
export function importBaseline(store, sourceRepoPath, ref, expectedCommit, binding = {}) {
  git(store, ['fetch', ...fetchBaseline(sourceRepoPath, ref)]);
  return pinBaseline(store, expectedCommit, binding);
}

/**
 * `importBaseline` for the runner: it does not hold the event loop (a 1 GiB baseline takes seconds
 * to fetch), and it fetches depth 1, because assembly needs the baseline's own trees and nothing
 * before it.
 */
export async function importBaselineInterruptible(store, sourceRepoPath, ref, expectedCommit, binding = {}, signal) {
  await gitAsync(store, ['fetch', '--depth=1', ...fetchBaseline(sourceRepoPath, ref)], { timeoutMs: 300_000, signal });
  return pinBaseline(store, expectedCommit, binding);
}

const fetchBaseline = (sourceRepoPath, ref) => ['--no-tags', '--quiet', '--no-write-fetch-head',
  '--', path.resolve(sourceRepoPath), `+${ref}:refs/private/baseline`];

function pinBaseline(store, expectedCommit, binding) {
  const commit = gitText(store, ['rev-parse', 'refs/private/baseline^{commit}']);
  if (expectedCommit && commit !== expectedCommit) {
    throw new AdmissionError('baseline_mismatch',
      `baseline_mismatch: store fetched ${commit}, job expects ${expectedCommit}`);
  }
  pinRunnerContext(store, { ...binding, baseCommit: commit });
  return commit;
}

/**
 * Build one participant's synthetic commit from its complete overlay.
 *
 * Admission happens entirely BEFORE any Git write: schema, semantics, then the
 * pinned-baseline comparison. `snapshot.baseCommit` is a participant claim; it
 * is checked against the runner's pinned context, not merely against object
 * existence. Every ancestor of B is present in the store after the fetch, so
 * "is a commit here" admits stale baselines.
 *
 * @returns {{sessionId:string, commit:string, tree:string, manifestHash:string}}
 */
function* writeSnapshotCommitSteps(store, snapshot, blobs, indexFile) {
  validateSnapshot(snapshot, blobs);

  const context = readRunnerContext(store);
  if (snapshot.baseCommit !== context.baseCommit) {
    throw new AdmissionError('baseline_mismatch',
      `baseline_mismatch: snapshot ${snapshot.sessionId} declares ${snapshot.baseCommit}, ` +
      `job pins ${context.baseCommit}`);
  }
  if (context.projectId !== null && snapshot.projectId !== context.projectId) {
    throw new AdmissionError('project_mismatch',
      `project_mismatch: snapshot ${snapshot.sessionId} declares ${snapshot.projectId}, ` +
      `job pins ${context.projectId}`);
  }
  if (context.epochId !== null && snapshot.epochId !== context.epochId) {
    throw new AdmissionError('epoch_mismatch',
      `epoch_mismatch: snapshot ${snapshot.sessionId} declares ${snapshot.epochId}, ` +
      `job pins ${context.epochId}`);
  }
  const base = context.baseCommit;
  if (gitText(store, ['cat-file', '-t', base]) !== 'commit') {
    throw new AdmissionError('baseline_missing', `pinned baseline ${base} is not a commit in the private store`);
  }

  // ---- from here on we write, and only into the private store --------------
  const opts = { indexFile };
  try {
    git(store, ['read-tree', base], opts);
  } catch (error) {
    // Git stops here at a name it will not have in an index, such as `git~1`.
    const name = /^error: invalid path '([^\n]*)'$/m.exec(error.detail?.stderr ?? '')?.[1];
    if (name === undefined) throw error;
    throw new AdmissionError('unstorable_start', `the starting commit holds ${name}, which Git cannot store`);
  }
  // NUL-terminated `--index-info` records. The newline-delimited form lets Git
  // apply pathname unquoting, which silently rewrote a filename whose literal
  // first character is a double quote. `-z` disables quoting on both sides, so
  // the declared bytes are the bytes written. `--force-remove`/`--cacheinfo`
  // are not usable here: both demand a work tree a bare store does not have.
  // One `hash-object` per upsert is unavoidable here: the content is in memory,
  // not on disk, and each object must be written to the private store. What was
  // wrong was doing all of them in one uninterruptible burst -- 400 files held
  // the event loop for ~4.8s, so a 1ms abort timer could not fire until the
  // whole participant was admitted. The loop now yields periodically, so an
  // interruptible caller observes cancellation PART WAY THROUGH a participant.
  const records = [];
  // What the tree has to hold afterwards: the starting commit with exactly this overlay on it.
  const wanted = entriesOf(store, base, (name) => {
    throw new AdmissionError('unstorable_start', `the starting commit lists ${name} twice`);
  });
  for (let i = 0; i < snapshot.files.length; i += 1) {
    if (i > 0 && i % ADMISSION_BATCH_SIZE === 0) yield i;
    const file = snapshot.files[i];
    const head = file.operation === 'delete'
      ? `0 ${'0'.repeat(40)} 0\t`
      : `${file.mode} ${gitText(store, ['hash-object', '-w', '-t', 'blob', '--stdin'],
          { ...opts, input: blobs.get(file.sha256) })} 0\t`;
    records.push(Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(file.path, 'utf8'), Buffer.from([0])]));
    const key = Buffer.from(file.path, 'utf8').toString('latin1');
    if (file.operation === 'delete') wanted.delete(key);
    else wanted.set(key, `${head.slice(0, 6)} ${head.slice(7).split(' ')[0]}`);
  }
  if (records.length > 0) {
    git(store, ['update-index', '-z', '--index-info'], { ...opts, input: Buffer.concat(records) });
  }
  const tree = gitText(store, ['write-tree'], opts);
  assertHolds(store, tree, wanted, snapshot);
  const commit = gitText(store, ['commit-tree', tree, '-p', base], {
    ...opts,
    input: `cocurrent snapshot ${snapshot.sessionId} seq ${snapshot.sequence}\n`,
  });
  return { sessionId: snapshot.sessionId, commit, tree, manifestHash: snapshot.manifestHash };
}

/** `mode oid` of every entry, by the bytes of its path (latin1 keeps each byte as it is). */
export function entriesOf(store, treeish, twice) {
  const entries = new Map();
  for (const entry of treeEntries(store, treeish)) {
    const key = entry.pathBytes.toString('latin1');
    if (entries.has(key)) twice(entry.pathBytes.toString('utf8'));
    entries.set(key, `${entry.mode} ${entry.oid}`);
  }
  return entries;
}

/**
 * Whatever went in came out. Git can leave out a name it calls unsafe (`git~1`, `.git.`), and give
 * a file up for a folder of the same name, and still exit 0; a check would then pass without it.
 */
function assertHolds(store, tree, wanted, snapshot) {
  const held = entriesOf(store, tree, () => {});
  const lost = [...wanted].find(([key, value]) => held.get(key) !== value)?.[0]
    ?? [...held.keys()].find((key) => !wanted.has(key));
  if (lost === undefined) return;
  const name = Buffer.from(lost, 'latin1').toString('utf8');
  if (snapshot.files.some((file) => file.path === name || name.startsWith(`${file.path}/`)
    || file.path.startsWith(`${name}/`))) {
    throw new AdmissionError('unstorable_path',
      `${name} is a file name Git cannot store, or one that is also used as a folder; rename it`);
  }
  throw new AdmissionError('unstorable_start',
    `the starting commit holds ${name}, which Git cannot store or which is also used as a folder`);
}

/** Files admitted between yields. */
const ADMISSION_BATCH_SIZE = 32;

/**
 * Admit one participant synchronously. Unchanged public behaviour: the
 * generator is drained without ever returning to the event loop.
 */
export function writeSnapshotCommit(store, snapshot, blobs, indexFile) {
  const steps = writeSnapshotCommitSteps(store, snapshot, blobs, indexFile);
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

/**
 * Admit one participant interruptibly, driving the SAME generator so
 * validation, the private index, baseline identity and the written bytes are
 * identical. The event loop is handed back periodically, so cancellation is
 * observed part way through a participant rather than only after it.
 *
 * `onProgress` is awaited at each yield; throwing from it cancels admission.
 */
export async function writeSnapshotCommitInterruptible(store, snapshot, blobs, indexFile, onProgress) {
  const steps = writeSnapshotCommitSteps(store, snapshot, blobs, indexFile);
  let step = steps.next();
  while (step.done !== true) {
    await onProgress(step.value);
    step = steps.next();
  }
  return step.value;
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
  // Reported conflict paths use the same code-point order as the manifest, so
  // two runs over the same inputs cannot disagree about their presentation.
  return { tree, conflicts: [...conflicts].toSorted(comparePathsByCodePoint), messages: messages.slice(0, 20) };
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
  // Session IDs are bounded ASCII per docs/CONTRACTS.md, so UTF-16 and
  // code-point order coincide here; audited during the A4 correction and left
  // alone deliberately rather than changed for symmetry.
  const ordered = [...snapshotCommits].toSorted((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  const order = ordered.map((s) => s.sessionId);
  let aggregate = ordered[0].commit;
  for (let i = 1; i < ordered.length; i += 1) {
    const next = ordered[i];
    // A file added to a folder that another side renamed stays where it was saved. File renames are
    // still followed (merge-tree of Git 2.39 cannot be told not to); notAsSaved catches what moves.
    const res = git(store, ['-c', 'merge.directoryRenames=false', 'merge-tree', '-z', '--write-tree', aggregate, next.commit],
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
  const moved = notAsSaved(store, ordered, aggregate);
  if (moved.length > 0) {
    return {
      status: 'conflict', order, failedAt: order.at(-1), mergedSoFar: order.slice(0, -1), conflicts: moved,
      messages: [{ type: 'CONFLICT (moved)', message:
        `${moved.slice(0, 5).join(', ')} would not come out as saved: one participant renamed or moved what another changed` }],
    };
  }
  return {
    status: 'assembled',
    tree: gitText(store, ['rev-parse', `${aggregate}^{tree}`]),
    commit: aggregate,
    order,
  };
}

/** What `to` changes of `from`: path (as latin1 bytes) to `mode oid`; a deletion is mode 000000. */
function changesOf(store, from, to) {
  const out = git(store, ['diff-tree', '-r', '-z', '--no-renames', from, to], { maxBytes: 64 << 20 });
  const fields = out.stdout.toString('latin1').split('\0');
  const changes = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , oid] = fields[i].split(' ');
    changes.set(fields[i + 1], `${mode} ${oid}`);
  }
  return changes;
}

/**
 * The paths that did not come out of the merge as they went in. A path only one value was saved for
 * must hold exactly that; one saved differently must still be there, merged; and nothing that no
 * participant touched may change. Git follows a rename and moves another's edit, and exits 0.
 */
function notAsSaved(store, participants, aggregate) {
  const base = `${participants[0].commit}^`;
  const saved = new Map();
  for (const { commit } of participants) {
    for (const [name, value] of changesOf(store, base, commit)) {
      saved.set(name, (saved.get(name) ?? new Set()).add(value));
    }
  }
  const merged = changesOf(store, base, aggregate);
  const wrong = [...saved].filter(([name, values]) => {
    const now = merged.get(name);
    return values.size === 1 ? now !== [...values][0] : now === undefined || now.startsWith('000000');
  }).map(([name]) => name);
  return [...wrong, ...[...merged.keys()].filter((name) => !saved.has(name))]
    .map((name) => Buffer.from(name, 'latin1').toString('utf8'))
    .toSorted(comparePathsByCodePoint);
}

/**
 * `ls-tree -r -z` entries as {mode, type, oid, path, pathBytes, pathValid}.
 *
 * The listing is parsed as BYTES. Decoding the whole listing as UTF-8 first
 * would silently rewrite any name that is not valid UTF-8 into U+FFFD, which
 * changes the identity of the entry: raw bytes `78 ff` would come back as
 * `78 ef bf bd` and a caller could then create a file under a name the tree
 * never contained.
 *
 * Names are decoded strictly. A name that is not valid UTF-8 yields
 * `path: null` and `pathValid: false`, with the raw bytes preserved in
 * `pathBytes` so a caller can refuse it explicitly rather than act on a
 * corrupted string. A name that legitimately CONTAINS U+FFFD is valid UTF-8
 * and decodes normally, so the two cases stay distinguishable.
 */
// `fatal` refuses invalid UTF-8. `ignoreBOM: true` is required as well and its
// name is the opposite of what it does: WITHOUT it the decoder silently strips
// a leading EF BB BF, so a tree entry named "\uFEFFsource.ts" would come back as
// "source.ts" and materialize under a filename the tree never contained. With
// it, U+FEFF is treated as an ordinary character and the bytes round-trip.
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function treeEntries(store, treeish) {
  // About 100 bytes an entry: room for several times the 50,000 files a check accepts.
  const raw = git(store, ['ls-tree', '-r', '-z', '--full-tree', treeish], { maxBytes: 64 << 20 }).stdout;
  const entries = [];
  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf(0, start);
    if (end === -1) end = raw.length;
    if (end > start) {
      const record = raw.subarray(start, end);
      const tab = record.indexOf(0x09);
      // The header is `<mode> <type> <oid>` and is always ASCII.
      const [mode, type, oid] = record.subarray(0, tab).toString('ascii').split(' ');
      const pathBytes = record.subarray(tab + 1);
      // Named `decodedPath`, not `path`: `path` is the imported node:path module
      // in this file, and shadowing it here would be a genuine hazard.
      let decodedPath = null;
      try {
        const candidate = STRICT_UTF8.decode(pathBytes);
        // Re-encode and compare: a decode that is not byte-exact has invented a
        // name, whatever the reason. Treat that as unrepresentable rather than
        // trusting the decoder's defaults.
        decodedPath = Buffer.from(candidate, 'utf8').equals(pathBytes) ? candidate : null;
      } catch {
        decodedPath = null; // not representable; the caller must refuse it
      }
      entries.push({ mode, type, oid, path: decodedPath, pathBytes, pathValid: decodedPath !== null });
    }
    start = end + 1;
  }
  return entries;
}

/**
 * Read a blob out of an assembled tree, for assertions on actual content.
 * Resolved through an exact path match on the tree listing rather than
 * `<tree>:<path>` revision syntax, which would itself re-interpret quoting.
 */
export function readAssembled(store, treeish, filePath) {
  validatePath(filePath);
  const entry = treeEntries(store, treeish).find((e) => e.path === filePath);
  if (entry === undefined) throw new AdmissionError('path_absent', `path not present in tree: ${filePath}`);
  return git(store, ['cat-file', 'blob', entry.oid]).stdout;
}

/** List `<mode> <type> <oid>\t<path>` for an assembled tree. */
export function listTree(store, treeish) {
  return treeEntries(store, treeish).map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.path}`);
}
