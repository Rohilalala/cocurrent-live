// Baseline-relative overlay capture.
//
// The overlay is the difference between the SAVED working state of a worktree
// and the baseline tree B. It is deliberately NOT `git diff HEAD`: a change
// committed on a descendant branch is part of the saved state and must appear,
// and a committed change that was later undone in the saved file must NOT
// appear, because the saved bytes equal B again.
//
// Skipped paths fall into THREE classes, because "deterministic" does not mean
// "irrelevant". Collapsing them is how a changed source file silently keeps its
// old baseline meaning:
//   excluded    - policy-excluded artifacts outside captured scope (.env*,
//                 node_modules/, dist/, coverage/). Their omission carries no
//                 source meaning, so the capture stays complete and eligible.
//   unsupported - relevant source inside captured scope that this pilot cannot
//                 represent (binary, oversize, symlink, submodule). We know it
//                 was omitted, but the v0.2.0 wire Snapshot has no field to say
//                 so, and an omitted entry is indistinguishable from unchanged.
//                 The capture is still COMPLETE (we determined the state) but
//                 NOT ELIGIBLE for wire emission. What B itself holds, untouched,
//                 is never listed: it is not part of the save.
//   refusals    - we could NOT determine the saved state (a symlinked or
//                 unreadable ancestor, an I/O or permission error, a file that
//                 changed under us). Neither complete nor eligible.
//
// `complete` and `eligible` are deliberately separate and are NOT synonyms:
//   complete = the saved state was determined for every candidate examined.
//   eligible = a wire Snapshot can carry this capture's full meaning.
// A binary source file is complete-but-ineligible. Never read `complete` as
// evidence of verification coverage.
//
// NOT AN ATOMIC FILESYSTEM SNAPSHOT. The working set is enumerated ONCE, then
// each path is visited in turn, so a capture spans an interval rather than an
// instant. Per ENTRY the guarantee is exact: the hash, size and mode describe
// the bytes read through one descriptor, and a file that changes during its own
// read is retried and then refused rather than emitted. ACROSS entries there is
// no such guarantee: a file saved after an earlier path was read is captured in
// its newer state next to the earlier path's older state, a path created after
// enumeration is invisible until the next scan, and a rename mid-scan reads as
// a bare deletion. docs/SNAPSHOTS.md already frames this as "a best-effort
// stable saved snapshot, not an OS-wide atomic transaction"; it is restated
// here so no consumer of `files` mistakes the manifest for a single-instant
// view of the worktree. See test/consistency.test.mjs, which pins each case.
// Note also that the approved design says to RESCHEDULE after concurrent edits;
// this proof only retries the affected file and then refuses. Rescheduling
// belongs to the future watcher/adapter, and is not implemented here.
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync } from 'node:fs';
import path from 'node:path';
import { gitBatchBlobs, gitBatchCheck, gitBuffer, gitText, gitTry, splitNul } from './git.mjs';

export const DEFAULT_LIMITS = Object.freeze({
  maxFileBytes: 1024 * 1024, // docs/SNAPSHOTS.md pilot rule: refuse >1MB files
  maxOverlayBytes: 20 * 1024 * 1024, // default cap on INCLUDED changed bytes
  binarySniffBytes: 8000,
  readRetries: 3,
});

// Policy-excluded artifacts. Omitting these carries no source meaning.
export const EXCLUDED_REASONS = Object.freeze(['excluded_path']);

// Relevant source this pilot cannot represent on the wire. Known omission, but
// an omitted path is indistinguishable from an unchanged one, so these block
// wire emission until an approved schema can carry them.
export const UNSUPPORTED_REASONS = Object.freeze([
  'baseline_symlink', 'binary', 'credential_content', 'file_too_large', 'submodule', 'symlink',
]);

// Every known omission, excluded plus unsupported. Reported for diagnostics.
export const LIMITATION_REASONS = Object.freeze(
  [...EXCLUDED_REASONS, ...UNSUPPORTED_REASONS].toSorted(),
);

// Safety refusals: the saved state could not be determined at all.
export const REFUSAL_REASONS = Object.freeze([
  'ancestor_not_directory', 'ancestor_symlink', 'changed_during_capture',
  'directory_replaces_file', 'io_error', 'not_a_regular_file', 'permission_denied',
  'read_error', 'unsafe_path',
]);

// Never captured, even if a lead's allowlist forgot them.
const EXCLUDED_SEGMENTS = new Set(['.git', 'node_modules', '.cocurrent-local', 'dist', 'coverage']);

// Folders a tool fills by itself, which a project may have forgotten to ignore. Left out only for
// files Git does not know: nobody is protected in an excluded folder, so only what is certainly
// generated. By name where the name says it; `target`, `venv` and `obj` only with the file their
// tool writes there, since each is also a name for source. `bin`, `build` and `vendor` hold
// hand-written and committed code often enough that they are never left out.
const GENERATED_NAMES = new Set([
  '__pycache__', '.gradle', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.venv',
]);
const GENERATED_MARKS = new Map([
  ['obj', 'project.assets.json'], ['target', 'CACHEDIR.TAG'], ['venv', 'pyvenv.cfg'],
]);

/** Whether a folder above `relPath` is certainly a tool's output. */
function isGenerated(root, relPath, marked) {
  const folders = relPath.split('/').slice(0, -1);
  return folders.some((name, i) => {
    if (GENERATED_NAMES.has(name)) return true;
    const mark = GENERATED_MARKS.get(name);
    if (mark === undefined) return false;
    const file = path.join(root, ...folders.slice(0, i + 1), mark);
    let found = marked.get(file);
    if (found === undefined) marked.set(file, found = existsSync(file));
    return found;
  });
}

// Credential locations (CC-004, review CR-01): the SAME policy file the server's
// isTransportExcludedPath reads, so the two cannot drift. Read by relative path so
// proof/ stays dependency-free.
const SENSITIVE = JSON.parse(
  readFileSync(new URL('../../../../specs/sensitive-paths.json', import.meta.url), 'utf8'),
);
const SENSITIVE_PATHS = SENSITIVE.paths.map((p) => p.split('/'));

// Credential content (R12): the SAME signature file `findCredentials` in @cocurrent/contracts
// reads, pinned to it by apps/server/test/credential-content.test.ts.
const CREDENTIAL_SPEC = JSON.parse(
  readFileSync(new URL('../../../../specs/credential-signatures.json', import.meta.url), 'utf8'),
);
const CREDENTIAL_SIGNATURES = CREDENTIAL_SPEC.signatures.map((s) => ({
  ...s, regex: new RegExp(s.base64Of ? s.pattern : `${CREDENTIAL_SPEC.startBoundary}(?:${s.pattern})`, 'g'),
}));
const TOKEN_BYTE = new RegExp(CREDENTIAL_SPEC.tokenByte);
const PLACEHOLDER_BODY = new RegExp(CREDENTIAL_SPEC.placeholderBody);
const KEY = CREDENTIAL_SPEC.keyMaterial;
const KEY_DECODE = KEY.decode.map(([pattern, to]) => [new RegExp(pattern, 'gm'), to]);
const KEY_ARMOR = new RegExp(KEY.armorLine, 'gm');
const KEY_STOP = new RegExp(KEY.stop);
const KEY_RUN = new RegExp(KEY.run, 'g');
const KEY_TAIL = new RegExp(KEY.tail);

/** Enough key material after a key header, per spec `keyMaterial`. Linear: a bounded window. */
function keyMaterialAfter(text, from, prefixes) {
  let window = text.slice(from, from + KEY.window);
  for (const p of prefixes) if (window.includes(p)) window = window.slice(0, window.indexOf(p)); // next header
  for (const [pattern, to] of KEY_DECODE) window = window.replace(pattern, to);
  window = window.replace(KEY_ARMOR, '');
  const stop = window.search(KEY_STOP);
  const body = stop < 0 ? window : window.slice(0, stop);
  let count = 0;
  for (const run of body.match(KEY_RUN) ?? []) count += run.length;
  // The short last line of a wrapped key, right before its END line, counts too.
  if (window[stop] === '-') count += body.match(KEY_TAIL)?.[0].length ?? 0;
  return count >= KEY.min;
}

/** Base64 whose decoded bytes hold a header of signature `id` with key material (spec `base64Of`). */
function decodesToKey(encoded, id) {
  const { pattern, prefixes } = CREDENTIAL_SIGNATURES.find((s) => s.id === id);
  const text = Buffer.from(encoded, 'base64').toString('latin1'); // whitespace is skipped
  const header = new RegExp(pattern).exec(text);
  return header !== null && keyMaterialAfter(text, header.index + header[0].length, prefixes);
}

/**
 * Credential signatures in `bytes` (a Buffer), per specs/credential-signatures.json, in signature
 * order then by offset: `{ id, block, offset, line }` only. Nothing derived from the matched value
 * is returned. The start boundary (spec `startBoundary`) is a lookbehind so the engine never
 * rescans inside a token run.
 */
export function findCredentials(bytes) {
  const raw = bytes.toString('latin1');
  const found = [];
  // UTF-16/32 text interleaves NUL bytes: a NUL-free view finds an ASCII token in it too. That view
  // only adds signatures the raw view did not find, and its line numbers are unknown (null).
  for (const text of raw.includes('\0') ? [raw, raw.replaceAll('\0', '')] : [raw]) {
    const seen = new Set(found.map((f) => f.id));
    for (const { id, block, prefixes, regex, keyMaterial, base64Of } of CREDENTIAL_SIGNATURES) {
      if (seen.has(id) || !prefixes.some((p) => text.includes(p))) continue;
      let line = 1;
      let counted = 0;
      for (const m of text.matchAll(regex)) {
        const end = m.index + m[0].length;
        if (!base64Of && end < text.length && TOKEN_BYTE.test(text[end])) continue;
        const body = m.slice(1).find((g) => g !== undefined) ?? m[0];
        if (body.includes('EXAMPLE') || new Set(body).size <= 3 || PLACEHOLDER_BODY.test(body)) continue;
        if (keyMaterial && !keyMaterialAfter(text, end, prefixes)) continue;
        if (base64Of && !decodesToKey(m[0], base64Of)) continue;
        for (; counted < m.index; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
        found.push({ id, block, offset: m.index, line: text === raw ? line : null });
      }
    }
  }
  return found;
}

export class BaselineMismatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BaselineMismatchError';
    this.code = 'baseline_mismatch';
  }
}

export class OverlayCapError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OverlayCapError';
    this.code = 'overlay_cap_exceeded';
  }
}

const describeOmissions = (list) => list.map((entry) => `${entry.path} (${entry.reason})`).join(', ');

export class IneligibleOverlayError extends Error {
  constructor({ unsupported = [], refusals = [] }) {
    const describe = describeOmissions;
    const parts = [];
    if (unsupported.length) parts.push(`unsupported source: ${describe(unsupported)}`);
    if (refusals.length) parts.push(`refusals: ${describe(refusals)}`);
    super(`overlay is ineligible for a wire snapshot; ${parts.join('; ')}`);
    this.name = 'IneligibleOverlayError';
    this.code = 'overlay_ineligible';
    this.unsupported = unsupported;
    this.refusals = refusals;
  }
}

/** Refusals about one file's own bytes: it is there and cannot be read. */
const UNREADABLE = new Set(['io_error', 'permission_denied', 'read_error']);
/** The most saved files a manifest names as left out (specs/protocol.schema.json Snapshot). */
export const MAX_NAMED_LEFT_OUT = 1000;

/**
 * The files of `overlay` a save can go without, as the manifest and the capture digest name them:
 * `{ unsupported?, unsupportedMore? }`. Null when something leaves the rest unknown too (a
 * symlinked folder, a file changing under the read): then nothing may be sent.
 */
export function leftOutOf(overlay) {
  if (!overlay.refusals.every((r) => UNREADABLE.has(r.reason))) return null;
  const all = [
    ...overlay.unsupported.map(({ path: p, reason }) => ({ path: p, reason })),
    ...overlay.refusals.map(({ path: p }) => ({ path: p, reason: 'unreadable' })),
  ];
  if (all.length === 0) return {};
  // A credential is named first, so that its owner is told however many there are.
  const named = all.toSorted((a, b) => (b.reason === 'credential_content') - (a.reason === 'credential_content'))
    .slice(0, MAX_NAMED_LEFT_OUT).toSorted((a, b) => compareCodePoints(a.path, b.path));
  return { unsupported: named, ...(all.length > named.length && { unsupportedMore: all.length - named.length }) };
}

/**
 * Unicode code-point ordering, matching Python's string comparison and the
 * shared canonicalizer. JavaScript's default string comparison uses UTF-16 code
 * units, so a non-BMP character (a leading surrogate, 0xD800-0xDBFF) sorts
 * BEFORE U+E000..U+FFFF, which is the opposite of code-point order. Using the
 * default here would make the companion and the server disagree about manifest
 * identity for a path containing an astral character.
 */
export function compareCodePoints(a, b) {
  const left = [...a];
  const right = [...b];
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    const delta = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Canonical JSON per docs/CONTRACTS.md: recursively sorted object keys,
 * preserved array order, no whitespace, and no non-integer numbers.
 */
export function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new TypeError(`non-integer number in canonical input: ${value}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).toSorted(compareCodePoints);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported canonical type: ${typeof value}`);
}

/** Repository-relative POSIX path validation. Rejects absolute, parent, NUL and backslash paths. */
export function isSafeRepoPath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/')) return false;
  const segments = p.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return true;
}

/**
 * Policy-excluded artifacts, by repository-relative POSIX path.
 *
 * Exported so an event source can use the SAME policy to decide what is not
 * worth a dirty hint. That is an event/resource filter only: capture always
 * computes a FULL baseline-relative overlay and decides omission itself. Two
 * copies of this list would drift, and a drifted watcher filter that is mistaken
 * for capture scope is exactly how source silently stops being captured.
 */
/**
 * The name a Windows receiver resolves a path component to (trailing dots and spaces dropped,
 * `name:stream` is a stream of `name`), the same as the server's `transportName`.
 */
function transportName(segment) {
  return segment.split(':')[0].replace(/(?<![. ])[. ]+$/, '');
}

/**
 * A credential location from specs/sensitive-paths.json: an entry's components occur consecutively
 * anywhere in the path, or the last component ends with one of its extensions. Lower case, Windows
 * name resolution, `\` read as a separator too: the same rule as `isSensitivePath` in contracts.
 */
function isSensitivePath(p) {
  const segments = p.split(/[/\\]/).map((s) => transportName(s).toLowerCase());
  const base = segments[segments.length - 1];
  return SENSITIVE.extensions.some((ext) => base.endsWith(ext))
    || SENSITIVE_PATHS.some((entry) => segments.some((_, i) => entry.every((part, j) => segments[i + j] === part)));
}

export function isExcludedPath(p) {
  const segments = p.split('/').map(transportName);
  // `.git` and the `.env` family in any letter case: a case-insensitive file system (macOS) opens
  // `.ENV` as `.env`, and the server refuses them in any case (isTransportExcludedPath, review 32).
  // Decided 2026-09-24: every `.env*` name except `.env.example`, and any file named HEAD.
  if (segments.some((s) => EXCLUDED_SEGMENTS.has(s) || s.toLowerCase() === '.git')) return true;
  if (isSensitivePath(p)) return true;
  const base = segments[segments.length - 1].toLowerCase();
  // The template exception is the exact name only (`.env.example.` is another file on macOS).
  const raw = p.split('/').pop().toLowerCase();
  return base === 'head' || (base.startsWith('.env') && raw !== '.env.example');
}

const isExcluded = isExcludedPath;

/**
 * Classify a filesystem error. Only ENOENT is verified absence; everything else
 * means we do not know what is there, so it must never become a deletion.
 */
function errorReason(error) {
  switch (error.code) {
    case 'EACCES':
    case 'EPERM':
      return 'permission_denied';
    case 'ELOOP':
      return 'ancestor_symlink';
    case 'ENOTDIR':
      return 'ancestor_not_directory';
    default:
      return 'io_error';
  }
}

function looksBinary(buffer, sniffBytes) {
  const end = Math.min(buffer.length, sniffBytes);
  for (let i = 0; i < end; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/** The first bytes of a file, or none when it cannot be read. */
function headOf(file, size) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const head = Buffer.alloc(size);
    return head.subarray(0, readSync(fd, head, 0, size, 0));
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The commit a submodule's folder has checked out: null when nothing is (an empty folder), '' when
 * it cannot be told. Git is never run inside it (`status` or `diff` would, under the submodule's
 * own configuration, which can name programs): only `rev-parse HEAD` on its Git folder. So an edit
 * inside it at the same commit is that repository's and is not seen here.
 */
function checkedOut(folder) {
  try {
    if (readdirSync(folder).length === 0) return null;
    const dotGit = path.join(folder, '.git');
    const gitDir = lstatSync(dotGit).isDirectory() ? dotGit
      : path.resolve(folder, readFileSync(dotGit, 'utf8').replace(/^gitdir: /, '').trim());
    return gitText(folder, [`--git-dir=${gitDir}`, 'rev-parse', 'HEAD']);
  } catch {
    return '';
  }
}

/** Baseline tree of B as a Map<path, {mode, oid}>. */
function readBaselineTree(root, baseCommit) {
  const out = gitBuffer(root, ['ls-tree', '-r', '-z', '--full-tree', `${baseCommit}^{tree}`]);
  const entries = new Map();
  for (const record of splitNul(out)) {
    // "<mode> <type> <oid>\t<path>"
    const tab = record.indexOf('\t');
    const meta = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode: meta[0], type: meta[1], oid: meta[2] });
  }
  return entries;
}

// What the starting commit holds is not part of a save, whatever it is. "Holds" is by Git's own
// object id of the raw bytes (no filter is run), or for Git LFS by what the committed pointer names.
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-[^\n]*\n)*oid sha256:([0-9a-f]{64})\nsize (\d+)\n$/;

/** A hash that, fed `size` bytes, gives Git's id for them in this repository (`like` is one of its ids). */
const blobHasher = (like, size) => createHash(like.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`);

// What was already found out about a file as committed, so it is not read again while it is the
// same file. Git's caution for coarse clocks: one changed in the last two seconds is always read.
const known = new Map();
const RECENT_NS = 2_000_000_000n;
/** The file and the committed version a verdict is about, or null while it is too fresh to remember. */
function identity(base, stat) {
  const latest = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  return BigInt(Date.now()) * 1_000_000n - latest < RECENT_NS ? null
    : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${base.oid}:${base.mode}`;
}
function recall(file, id) {
  const found = known.get(file);
  return id !== null && found?.id === id ? found.same : undefined;
}
function remember(file, id, same) {
  if (id !== null) known.set(file, { id, same });
}
const modeOf = (stat) => ((stat.mode & 0o111n) !== 0n ? '100755' : '100644');

/** Whether bytes of `size`, hashed to `id` and `sha256`, are what `base` holds. */
const isBase = (base, size, id, sha256, lfs) => id === base.oid
  || (lfs !== undefined && lfs.size === size && lfs.sha256 === sha256());

/**
 * A file compared in pieces with what `base` holds: a generator, so whoever reads ahead can let
 * other work run between them. Unknown (unreadable, changing) is not unchanged.
 */
function* holdsBase(file, base, size, lfs) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const id = blobHasher(base.oid, size);
    const content = createHash('sha256');
    const piece = Buffer.allocUnsafe(256 * 1024);
    let read = 0;
    for (let n = readSync(fd, piece); n > 0; n = readSync(fd, piece)) {
      id.update(piece.subarray(0, n));
      if (lfs !== undefined) content.update(piece.subarray(0, n));
      read += n;
      yield;
    }
    return read === size && isBase(base, size, id.digest('hex'), () => content.digest('hex'), lfs);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const now = (steps) => {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

/** How long reading ahead works before it lets other work run. */
const SLICE_MS = 10;

/**
 * Before the first capture: read what is committed and untouched, a little at a time, so that the
 * capture itself (synchronous) has little left to read and a heartbeat is not held up. It only
 * fills the memory above; the capture decides everything again.
 */
export async function readAhead({ root, baseCommit }) {
  const resolved = gitText(root, ['rev-parse', `${baseCommit}^{commit}`]);
  const baseline = readBaselineTree(root, resolved);
  const pointers = lfsPointers(root, [...baseline.values()]);
  let since = performance.now();
  const breathe = async () => {
    if (performance.now() - since < SLICE_MS) return;
    await new Promise((resume) => setImmediate(resume));
    since = performance.now();
  };
  for (const [relPath, base] of baseline) {
    await breathe();
    if (base.type !== 'blob' || base.mode === '120000' || !isSafeRepoPath(relPath) || isExcluded(relPath)) continue;
    const file = path.join(root, relPath);
    let stat;
    try {
      stat = lstatSync(file, { bigint: true });
    } catch {
      continue;
    }
    const id = stat.isFile() ? identity(base, stat) : null;
    if (id === null || modeOf(stat) !== base.mode || recall(file, id) !== undefined) continue;
    const steps = holdsBase(file, base, Number(stat.size), pointers.get(base.oid));
    let step = steps.next();
    while (!step.done) {
      await breathe();
      step = steps.next();
    }
    // A small changed file is read by the capture anyway, for its bytes.
    if (step.value || stat.size > BigInt(DEFAULT_LIMITS.maxFileBytes)) remember(file, id, step.value);
  }
}

/** A pointer is this small; nothing larger is read out of Git. */
const MAX_POINTER_BYTES = 1024;
/** By object id, which names the content, so an entry never goes stale: a pointer's aim, or null. */
const pointerCache = new Map();

/** Which of the committed blobs are Git LFS pointers, and what each names. */
function lfsPointers(root, entries) {
  const unread = [...new Set(entries.filter((e) => e.type === 'blob').map((e) => e.oid))]
    .filter((oid) => !pointerCache.has(oid));
  if (unread.length > 0) {
    const wanted = new Map();
    for (const [oid, record] of gitBatchCheck(root, unread)) {
      if (record.type === 'blob' && record.size <= MAX_POINTER_BYTES) wanted.set(oid, record.size);
      else pointerCache.set(oid, null);
    }
    gitBatchBlobs(root, wanted, (oid, bytes) => {
      const lfs = LFS_POINTER.exec(bytes.toString('latin1'));
      pointerCache.set(oid, lfs && { sha256: lfs[1], size: Number(lfs[2]) });
    });
  }
  return new Map(entries.flatMap((e) => (pointerCache.get(e.oid) ? [[e.oid, pointerCache.get(e.oid)]] : [])));
}

/** lstat one ancestor directory. Never follows a symlink. */
function classifyDirectory(root, relDir) {
  try {
    const stat = lstatSync(path.join(root, relDir));
    if (stat.isSymbolicLink()) return { kind: 'refused', reason: 'ancestor_symlink' };
    if (!stat.isDirectory()) return { kind: 'refused', reason: 'ancestor_not_directory' };
    return { kind: 'ok', dev: stat.dev, ino: stat.ino };
  } catch (error) {
    // A genuinely missing ancestor means the whole subtree is absent, which is
    // a real deletion. Anything else is an unknown, not an absence.
    if (error.code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'refused', reason: errorReason(error) };
  }
}

/**
 * Walk every ancestor directory of `relPath`, memoized per directory.
 * A refused ancestor must stop the descendant becoming either an upsert or a
 * deletion: we cannot see what is really underneath it.
 */
function classifyAncestors(root, relPath, cache) {
  const parts = relPath.split('/');
  parts.pop();
  const chain = [];
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    let entry = cache.get(prefix);
    if (entry === undefined) {
      entry = classifyDirectory(root, prefix);
      cache.set(prefix, entry);
    }
    if (entry.kind !== 'ok') return { kind: entry.kind, reason: entry.reason, at: prefix };
    chain.push({ prefix, dev: entry.dev, ino: entry.ino });
  }
  return { kind: 'ok', chain };
}

/**
 * Read a regular file through a descriptor opened with O_NOFOLLOW.
 *
 * The bytes come from the descriptor that fstat validated, not from a pathname
 * resolved a second time, so a leaf swapped for a symlink after the lstat check
 * cannot be read. The ancestor chain is re-verified by dev/ino after the read.
 *
 * REMAINING LIMITATION: Node exposes no portable openat/O_RESOLVE_BENEATH, so a
 * directory swapped between the ancestor check and the open is still a window.
 * It is narrowed by the post-read dev/ino re-check, not eliminated. A capture in
 * that window is classified changed_during_capture, never emitted as source.
 */
function readRegularFile(root, relPath, limits, ancestorChain) {
  let fd;
  try {
    fd = openSync(path.join(root, relPath), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ELOOP' || error.code === 'EMLINK') return { refused: 'symlink' };
    if (error.code === 'ENOENT') return { refused: 'changed_during_capture' };
    if (error.code === 'EISDIR') return { refused: 'directory_replaces_file' };
    return { refused: errorReason(error) };
  }
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) return { refused: 'not_a_regular_file' };
    if (before.size > limits.maxFileBytes) return { refused: 'file_too_large' };

    // Bounded read: never allocate past the per-file limit, even if the file
    // grows between fstat and the read. One extra byte detects that growth.
    const capacity = Math.min(before.size, limits.maxFileBytes) + 1;
    const buffer = Buffer.allocUnsafe(capacity);
    let read = 0;
    while (read < capacity) {
      const n = readSync(fd, buffer, read, capacity - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read > limits.maxFileBytes) return { refused: 'file_too_large' };

    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || read !== after.size) {
      return { refused: 'changed_during_capture' };
    }
    for (const ancestor of ancestorChain) {
      try {
        const stat = lstatSync(path.join(root, ancestor.prefix));
        if (stat.isSymbolicLink() || stat.dev !== ancestor.dev || stat.ino !== ancestor.ino) {
          return { refused: 'changed_during_capture' };
        }
      } catch {
        return { refused: 'changed_during_capture' };
      }
    }
    return { bytes: buffer.subarray(0, read), stat: after };
  } catch (error) {
    return { refused: error.code === 'EACCES' || error.code === 'EPERM' ? 'permission_denied' : 'read_error' };
  } finally {
    closeSync(fd);
  }
}

/**
 * Capture the complete saved overlay of `root` relative to `baseCommit`.
 * Performs read-only Git plumbing and read-only filesystem access: never
 * touches HEAD, refs, the index or files.
 *
 * @param {(entry:{path:string, sha256:string, size:number, mode:string, bytes:Buffer}) => void} [options.onBytes]
 *   Optional sink invoked once per INCLUDED upsert, with the exact bytes the
 *   entry's digest was computed from. This exists so a publisher can persist a
 *   blob that provably matches the manifest without re-reading the path, which
 *   is the only way to guarantee the pair is coherent. Omitting it changes
 *   nothing: the bytes are simply discarded as before.
 */
export function captureOverlay({ root, baseCommit, limits = DEFAULT_LIMITS, onBytes }) {
  const resolvedBase = gitText(root, ['rev-parse', `${baseCommit}^{commit}`]);

  // The current branch must descend from B, else the overlay is meaningless.
  const ancestry = gitTry(root, ['merge-base', '--is-ancestor', resolvedBase, 'HEAD'], { allowed: [0, 1] });
  if (ancestry.status !== 0) {
    throw new BaselineMismatchError(`HEAD does not descend from baseline ${resolvedBase}`);
  }

  const baseline = readBaselineTree(root, resolvedBase);

  // Enumerate the saved working set. `git status` is deliberately avoided: it
  // refreshes and rewrites the participant's index.
  const tracked = splitNul(gitBuffer(root, ['ls-files', '-z']));
  const others = splitNul(gitBuffer(root, ['ls-files', '-z', '--others', '--exclude-standard']));

  const marked = new Map();
  const candidates = new Set([...baseline.keys(), ...tracked,
    ...others.filter((p) => !isGenerated(root, p, marked))]);

  // One batched look for the LFS pointers among the committed files, before the walk.
  const pointers = lfsPointers(root, [...baseline].filter(([p]) => isSafeRepoPath(p) && !isExcluded(p))
    .map(([, entry]) => entry));

  const files = [];
  const excluded = [];
  const unsupported = [];
  const refusals = [];
  const ancestorCache = new Map();
  let overlayBytes = 0;

  // A known omission is only harmless when the path was outside captured scope
  // by explicit policy. Anything else is relevant source we cannot represent.
  const limit = (p, reason) => {
    if (EXCLUDED_REASONS.includes(reason)) excluded.push({ path: p, reason });
    else unsupported.push({ path: p, reason });
  };
  const refuse = (p, reason) => refusals.push({ path: p, reason });

  for (const relPath of [...candidates].toSorted(compareCodePoints)) {
    if (!isSafeRepoPath(relPath)) {
      refuse(relPath, 'unsafe_path');
      continue;
    }
    if (isExcluded(relPath)) {
      limit(relPath, 'excluded_path');
      continue;
    }

    const base = baseline.get(relPath);
    // R1: a symlinked or unreadable ancestor must block BOTH an upsert and a
    // deletion. Neither the bytes nor the absence below it can be trusted.
    const ancestors = classifyAncestors(root, relPath, ancestorCache);
    if (ancestors.kind === 'refused') {
      refuse(relPath, ancestors.reason);
      continue;
    }

    let leaf = null;
    if (ancestors.kind === 'ok') {
      try {
        leaf = lstatSync(path.join(root, relPath), { bigint: true });
      } catch (error) {
        // R2: only ENOENT is verified absence. Everything else is unknown and
        // must never be published as a deletion.
        if (error.code !== 'ENOENT') {
          refuse(relPath, errorReason(error));
          continue;
        }
      }
    }
    // ancestors.kind === 'absent' leaves leaf null: the subtree really is gone.

    // A committed submodule or link cannot be sent; one that is as committed needs no sending.
    if (base && base.mode === '160000') {
      const head = leaf === null ? null : leaf.isDirectory() ? checkedOut(path.join(root, relPath)) : '';
      // With nothing checked out, what the index holds for it is what this save has.
      const commit = head ?? gitText(root, ['--literal-pathspecs', 'ls-files', '-s', '--', relPath]).split(' ')[1];
      if (commit !== base.oid) limit(relPath, 'submodule');
      continue;
    }
    if (base && base.mode === '120000') {
      const target = leaf?.isSymbolicLink() ? readlinkSync(path.join(root, relPath), { encoding: 'buffer' }) : null;
      if (target === null || blobHasher(base.oid, target.length).update(target).digest('hex') !== base.oid) {
        limit(relPath, 'baseline_symlink');
      }
      continue;
    }

    if (leaf === null) {
      if (base) {
        files.push({ path: relPath, operation: 'delete', sha256: null, size: 0, mode: base.mode });
      }
      continue;
    }

    if (leaf.isSymbolicLink()) {
      limit(relPath, 'symlink');
      continue;
    }
    if (leaf.isDirectory()) {
      refuse(relPath, 'directory_replaces_file');
      continue;
    }
    if (!leaf.isFile()) {
      refuse(relPath, 'not_a_regular_file');
      continue;
    }
    const file = path.join(root, relPath);
    const size = Number(leaf.size);
    const committed = base?.type === 'blob' && base.mode === modeOf(leaf) ? base : null;
    const id = committed && identity(committed, leaf);
    const before = committed ? recall(file, id) : undefined;
    if (before === true) continue;
    if (size > limits.maxFileBytes) {
      if (committed && before === undefined) {
        const same = now(holdsBase(file, committed, size, pointers.get(committed.oid)));
        remember(file, id, same);
        if (same) continue;
      }
      // A large picture or film is "binary": making it smaller would not get it sent.
      limit(relPath, looksBinary(headOf(file, limits.binarySniffBytes), limits.binarySniffBytes)
        ? 'binary' : 'file_too_large');
      continue;
    }

    let read = null;
    let lastRefusal = null;
    for (let attempt = 0; attempt <= limits.readRetries; attempt += 1) {
      const outcome = readRegularFile(root, relPath, limits, ancestors.chain);
      if (outcome.bytes !== undefined) {
        read = outcome;
        break;
      }
      lastRefusal = outcome.refused;
      // Only a transient change is worth retrying; a policy or safety refusal
      // will not resolve itself.
      if (outcome.refused !== 'changed_during_capture') break;
    }
    if (read === null) {
      if (LIMITATION_REASONS.includes(lastRefusal)) limit(relPath, lastRefusal);
      else refuse(relPath, lastRefusal ?? 'read_error');
      continue;
    }

    const digest = sha256Hex(read.bytes);
    const mode = (read.stat.mode & 0o111) !== 0 ? '100755' : '100644';

    // R3: compare against B BEFORE charging the overlay budget. An unchanged
    // file contributes zero changed bytes no matter how large it is.
    if (committed && mode === committed.mode && isBase(committed, read.bytes.length,
      blobHasher(committed.oid, read.bytes.length).update(read.bytes).digest('hex'),
      () => digest, pointers.get(committed.oid))) {
      remember(file, id, true);
      continue; // saved bytes and mode equal B: nothing to report
    }
    if (looksBinary(read.bytes, limits.binarySniffBytes)) {
      limit(relPath, 'binary');
      continue;
    }
    // R12: a plaintext credential in a file that WOULD BE UPLOADED blocks emission; a file equal
    // to B never leaves the laptop and is not scanned. Never dropped (an omitted path reads as
    // unchanged) or redacted (the manifest sha would lie). Checked before the entry is recorded,
    // so its digest is discarded and onBytes is never called for it.
    const credential = findCredentials(read.bytes).find((f) => f.block);
    if (credential) {
      unsupported.push({ path: relPath, reason: 'credential_content', signature: credential.id, line: credential.line });
      continue;
    }

    if (overlayBytes + read.bytes.length > limits.maxOverlayBytes) {
      throw new OverlayCapError(
        `included changed bytes exceed ${limits.maxOverlayBytes} at ${relPath}`,
      );
    }
    overlayBytes += read.bytes.length;
    files.push({ path: relPath, operation: 'upsert', sha256: digest, size: read.bytes.length, mode });
    // Hand out the EXACT bytes this entry's digest was computed from, straight
    // from the descriptor that fstat validated. A consumer that needs blob
    // content must never re-read the path: a second read can observe different
    // bytes and publish a blob that does not match the manifest it accompanies.
    if (onBytes) onBytes({ path: relPath, sha256: digest, size: read.bytes.length, mode, bytes: read.bytes });
  }

  const bySortedPath = (a, b) => {
    const byPath = compareCodePoints(a.path, b.path);
    return byPath !== 0 ? byPath : compareCodePoints(a.reason, b.reason);
  };
  files.sort(bySortedPath);
  excluded.sort(bySortedPath);
  unsupported.sort(bySortedPath);
  refusals.sort(bySortedPath);

  // Check the ACTUAL included total, not just the running counter.
  const includedBytes = files.reduce((sum, f) => sum + (f.operation === 'upsert' ? f.size : 0), 0);
  if (includedBytes !== overlayBytes) {
    throw new Error(`internal overlay accounting mismatch: ${includedBytes} != ${overlayBytes}`);
  }
  if (includedBytes > limits.maxOverlayBytes) {
    throw new OverlayCapError(`included changed bytes ${includedBytes} exceed ${limits.maxOverlayBytes}`);
  }

  // complete: the saved state was determined everywhere we looked.
  // eligible: a v0.2.0 wire Snapshot can carry this capture's full meaning.
  // Unsupported relevant source is complete-but-ineligible: we know exactly what
  // was omitted, but the wire object cannot say so, and an omitted path reads as
  // unchanged to any consumer.
  const complete = refusals.length === 0;
  const eligible = complete && unsupported.length === 0;
  return {
    baseCommit: resolvedBase,
    files,
    excluded,
    unsupported,
    refusals,
    // Combined view of every known omission, for diagnostics only. Eligibility
    // is decided by `unsupported`/`refusals`, never by this list.
    limitations: [...excluded, ...unsupported].toSorted(bySortedPath),
    overlayBytes: includedBytes,
    complete,
    eligible,
  };
}

/**
 * Build the wire Snapshot for specs/protocol.schema.json#/$defs/Snapshot.
 * manifestHash is the SHA-256 of the canonical snapshot with manifestHash
 * removed; every other field, `sessionId` and `sequence` included, is inside
 * the hashed body. Sequence ORDERING rules (monotonic per session, duplicate
 * idempotence, conflict on the same sequence with different content) are server
 * authority in docs/SNAPSHOTS.md; nothing here persists or enforces them.
 *
 * The emitted object describes the capture INTERVAL, not one filesystem
 * instant. See the module header: it must not be presented as an atomic
 * filesystem snapshot.
 *
 * Refuses an ineligible overlay outright. That covers two cases: a capture that
 * could not determine the saved state, AND a capture that omitted relevant
 * source it cannot represent. The second matters because the v0.2.0 Snapshot has
 * no field for omissions, so a tracked file turned binary would otherwise vanish
 * from an apparently complete manifest and leave the runner using stale baseline
 * text. Refusing to emit is the conservative option until a schema can carry the
 * omission; see the CMP-01 contract request. Nothing is invented here: no
 * unapproved wire property is added, no omission is encoded as a deletion, and
 * the sequence is untouched.
 */
export function buildSnapshot({
  projectId, sessionId, epochId, sequence, specRevision, intentRevision, overlay, leftOut,
}) {
  if (!overlay || !Array.isArray(overlay.files)) {
    throw new TypeError('buildSnapshot requires an overlay from captureOverlay');
  }
  // With `leftOut` (from leftOutOf) the manifest itself says what it goes without.
  if (!overlay.eligible && leftOut === undefined) {
    throw new IneligibleOverlayError({
      unsupported: overlay.unsupported ?? [],
      refusals: overlay.refusals ?? [],
    });
  }
  const body = {
    protocolVersion: '0.2.0',
    projectId,
    sessionId,
    epochId,
    baseCommit: overlay.baseCommit,
    sequence,
    specRevision,
    intentRevision,
    files: overlay.files,
    ...leftOut,
  };
  const manifestHash = sha256Hex(Buffer.from(canonicalJson(body), 'utf8'));
  return { ...body, manifestHash };
}
