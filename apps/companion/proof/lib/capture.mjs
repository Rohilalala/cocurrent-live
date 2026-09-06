// Baseline-relative overlay capture.
//
// The overlay is the difference between the SAVED working state of a worktree
// and the baseline tree B. It is deliberately NOT `git diff HEAD`: a change
// committed on a descendant branch is part of the saved state and must appear,
// and a committed change that was later undone in the saved file must NOT
// appear, because the saved bytes equal B again.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gitBuffer, gitText, gitTry, splitNul } from './git.mjs';

export const DEFAULT_LIMITS = Object.freeze({
  maxFileBytes: 1024 * 1024, // docs/SNAPSHOTS.md pilot rule: refuse >1MB files
  maxOverlayBytes: 20 * 1024 * 1024, // default overlay cap
  binarySniffBytes: 8000,
  readRetries: 3,
});

// Never captured, even if a lead's allowlist forgot them.
const EXCLUDED_SEGMENTS = new Set(['.git', 'node_modules', '.cocurrent-local', 'dist', 'coverage']);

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
    const keys = Object.keys(value).sort();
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

function isExcluded(p) {
  const segments = p.split('/');
  if (segments.some((s) => EXCLUDED_SEGMENTS.has(s))) return true;
  const base = segments[segments.length - 1];
  return base === '.env' || (base.startsWith('.env.') && base !== '.env.example');
}

function diskMode(stat) {
  return (stat.mode & 0o111) !== 0 ? '100755' : '100644';
}

function looksBinary(buffer, sniffBytes) {
  const end = Math.min(buffer.length, sniffBytes);
  for (let i = 0; i < end; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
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

// ponytail: one `git cat-file blob` spawn per shared path. Bounded and correct
// for pilot-sized overlays; move to a single `git cat-file --batch` stream if a
// baseline with thousands of touched files becomes a real workload.
function baselineBlobDigest(root, oid) {
  const bytes = gitBuffer(root, ['cat-file', 'blob', oid]);
  return { sha256: sha256Hex(bytes), size: bytes.length };
}

/**
 * Read a file and confirm it did not change underneath us. docs/SNAPSHOTS.md
 * requires verifying size/mtime before and after the read and retrying.
 */
function readStable(absolute, retries) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const before = lstatSync(absolute);
    const bytes = readFileSync(absolute);
    const after = lstatSync(absolute);
    if (before.size === after.size && before.mtimeMs === after.mtimeMs && bytes.length === after.size) {
      return { bytes, stat: after };
    }
  }
  return null; // unstable during capture; caller reschedules
}

/**
 * Capture the complete saved overlay of `root` relative to `baseCommit`.
 * Performs read-only Git plumbing: never touches HEAD, refs, the index or files.
 */
export function captureOverlay({ root, baseCommit, limits = DEFAULT_LIMITS }) {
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

  const candidates = new Set([...baseline.keys(), ...tracked, ...others]);

  const files = [];
  const unsupported = [];
  const excluded = [];
  const unstable = [];
  let overlayBytes = 0;

  const note = (list, p, reason) => list.push({ path: p, reason });

  for (const relPath of [...candidates].sort()) {
    if (!isSafeRepoPath(relPath)) {
      note(unsupported, relPath, 'unsafe_path');
      continue;
    }
    if (isExcluded(relPath)) {
      note(excluded, relPath, 'excluded_path');
      continue;
    }

    const base = baseline.get(relPath);
    if (base && base.mode === '160000') {
      note(unsupported, relPath, 'submodule');
      continue;
    }
    if (base && base.mode === '120000') {
      note(unsupported, relPath, 'baseline_symlink');
      continue;
    }

    let stat = null;
    try {
      stat = lstatSync(path.join(root, relPath));
    } catch {
      stat = null; // absent on disk
    }

    if (stat === null) {
      if (base) {
        // Present in B, absent from the saved state: an explicit deletion.
        files.push({ path: relPath, operation: 'delete', sha256: null, size: 0, mode: base.mode });
      }
      continue;
    }

    if (stat.isSymbolicLink()) {
      note(unsupported, relPath, 'symlink');
      continue;
    }
    if (stat.isDirectory()) {
      note(unsupported, relPath, 'directory_replaces_file');
      continue;
    }
    if (!stat.isFile()) {
      note(unsupported, relPath, 'not_a_regular_file');
      continue;
    }
    if (stat.size > limits.maxFileBytes) {
      note(unsupported, relPath, 'file_too_large');
      continue;
    }
    if (overlayBytes + stat.size > limits.maxOverlayBytes) {
      throw new OverlayCapError(`overlay exceeds ${limits.maxOverlayBytes} bytes at ${relPath}`);
    }

    const read = readStable(path.join(root, relPath), limits.readRetries);
    if (read === null) {
      note(unstable, relPath, 'changed_during_capture');
      continue;
    }
    if (looksBinary(read.bytes, limits.binarySniffBytes)) {
      note(unsupported, relPath, 'binary');
      continue;
    }
    if (read.bytes.length > limits.maxFileBytes) {
      note(unsupported, relPath, 'file_too_large');
      continue;
    }

    const digest = sha256Hex(read.bytes);
    const mode = diskMode(read.stat);

    if (base && base.type === 'blob') {
      const baseBlob = baselineBlobDigest(root, base.oid);
      if (baseBlob.sha256 === digest && base.mode === mode) {
        continue; // saved bytes and mode equal B: nothing to report
      }
    }

    overlayBytes += read.bytes.length;
    files.push({ path: relPath, operation: 'upsert', sha256: digest, size: read.bytes.length, mode });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    baseCommit: resolvedBase,
    files,
    unsupported,
    excluded,
    unstable,
    overlayBytes,
    complete: unstable.length === 0,
  };
}

/**
 * Build the wire Snapshot for specs/protocol.schema.json#/$defs/Snapshot.
 * manifestHash is the SHA-256 of the canonical snapshot with manifestHash removed.
 */
export function buildSnapshot({
  projectId, sessionId, epochId, baseCommit, sequence, specRevision, intentRevision, files,
}) {
  const body = {
    protocolVersion: '0.2.0',
    projectId,
    sessionId,
    epochId,
    baseCommit,
    sequence,
    specRevision,
    intentRevision,
    files,
  };
  const manifestHash = sha256Hex(Buffer.from(canonicalJson(body), 'utf8'));
  return { ...body, manifestHash };
}
