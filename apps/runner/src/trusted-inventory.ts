/**
 * Trusted-file inventory verification for the verification runner.
 *
 * PREPARATORY integrity verification. It answers exactly one question: do the
 * files at these relative paths under this root currently have these raw-byte
 * SHA-256 digests? Nothing else.
 *
 * It is NOT:
 *  - a RunnerJob or any other wire schema;
 *  - an aggregate `fixtureDigest` pre-image, which is an undecided shared
 *    contract; per-file digests are not that rollup;
 *  - image identity, provenance or authorization. A matching digest says the
 *    bytes are what was expected, not who put them there or that anyone
 *    approved them;
 *  - an execution engine. Nothing here runs the harness or a candidate.
 *
 * ATOMICITY LIMIT, stated rather than implied. A verification observes the tree
 * at one moment. Running it before and after some other step detects a change
 * that happened between the two observations; it is not a lock and not proof
 * against transient tampering inside either window. Immutable or read-only
 * storage supplies that boundary later, and this helper does not substitute for
 * it.
 *
 * Node builtins only. Pending shared adoption and container wiring.
 */
import { createHash } from 'node:crypto';
import { openSync, closeSync, fstatSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

/** Lowercase hex SHA-256 over the raw file bytes. Never normalized text. */
const SHA256_HEX = /^[a-f0-9]{64}$/;

export type InventoryProblem =
  | 'invalid_path'          // the declared path is not a safe relative POSIX path
  | 'duplicate_path'        // the same path appears more than once in the inventory
  | 'invalid_digest'        // the declared digest is not lowercase 64-hex
  | 'missing'               // no such entry under the root
  | 'not_regular_file'      // present, but a directory, device, socket, fifo…
  | 'symlink'               // the entry itself is a symbolic link
  | 'symlink_in_path'       // some intermediate directory component is a symlink
  | 'escapes_root'          // the resolved location lies outside the trusted root
  | 'digest_mismatch'       // present and readable, but the bytes differ
  | 'unreadable';           // present but could not be read

export interface InventoryEntry {
  /** Relative POSIX path under the trusted root. */
  readonly path: string;
  /** Expected lowercase hex SHA-256 of the raw bytes. */
  readonly sha256: string;
}

export interface InventoryObservation {
  readonly path: string;
  readonly problem: InventoryProblem;
  /** The digest that was expected, when one was validly declared. */
  readonly expected: string | null;
  /** The digest actually observed, when the bytes could be read. */
  readonly actual: string | null;
  readonly detail: string;
}

export interface InventoryVerification {
  /** True only when every declared entry matched and nothing was refused. */
  readonly verified: boolean;
  readonly root: string;
  /** Entries whose bytes matched exactly, in declared order. */
  readonly matched: readonly string[];
  /** Every problem found. Sorted by path, then problem, for stable reporting. */
  readonly observations: readonly InventoryObservation[];
  /** Total raw bytes hashed across matched and mismatched files. */
  readonly bytesHashed: number;
}

export class InventoryUsageError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'InventoryUsageError';
    this.code = code;
  }
}

/**
 * Safe relative POSIX path under a trusted root.
 *
 * Rejects empty, absolute, parent-traversing, NUL-bearing, backslash-bearing
 * and Windows drive-qualified paths. Backslash is refused rather than treated
 * as a separator: a path meaning one thing on POSIX and another on Windows has
 * no place in an inventory that is compared byte-for-byte.
 */
export function isSafeInventoryPath(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (candidate.includes('\0')) return false;
  if (candidate.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(candidate)) return false; // drive-qualified
  if (candidate.startsWith('/')) return false;
  if (isAbsolute(candidate)) return false;
  const segments = candidate.split('/');
  return !segments.some((s) => s === '' || s === '.' || s === '..');
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Read one entry's raw bytes, refusing anything that is not a regular file
 * reached without following a symlink.
 *
 * Every path component is checked with lstat, so a symlinked intermediate
 * directory is refused rather than followed. The file itself is opened with
 * O_NOFOLLOW and read from that descriptor, so the bytes hashed are the bytes
 * of the object that was validated.
 */
function readEntry(root: string, relPath: string): { bytes: Buffer } | { problem: InventoryProblem; detail: string } {
  const segments = relPath.split('/');
  let walked = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    walked = join(walked, segments[i] as string);
    let stat;
    try {
      stat = lstatSync(walked);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'missing', detail: `missing directory component: ${segments[i]}` };
      return { problem: 'unreadable', detail: `cannot stat component ${segments[i]}: ${code ?? String(error)}` };
    }
    if (stat.isSymbolicLink()) {
      return { problem: 'symlink_in_path', detail: `intermediate component is a symlink: ${segments[i]}` };
    }
    if (!stat.isDirectory()) {
      return { problem: 'not_regular_file', detail: `intermediate component is not a directory: ${segments[i]}` };
    }
  }

  const absolute = join(root, relPath);
  let leaf;
  try {
    leaf = lstatSync(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'missing', detail: 'no such file under the trusted root' };
    return { problem: 'unreadable', detail: `cannot stat: ${code ?? String(error)}` };
  }
  if (leaf.isSymbolicLink()) return { problem: 'symlink', detail: 'inventory entries must be regular files, not symlinks' };
  if (!leaf.isFile()) return { problem: 'not_regular_file', detail: 'inventory entries must be regular files' };

  let fd: number;
  try {
    // O_NOFOLLOW so a leaf swapped for a symlink after the lstat cannot be read.
    fd = openSync(absolute, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') return { problem: 'symlink', detail: 'entry became a symlink during verification' };
    return { problem: 'unreadable', detail: `cannot open: ${code ?? String(error)}` };
  }
  try {
    if (!fstatSync(fd).isFile()) return { problem: 'not_regular_file', detail: 'descriptor is not a regular file' };
    return { bytes: readFileSync(fd) };
  } catch (error) {
    return { problem: 'unreadable', detail: `cannot read: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
  } finally {
    closeSync(fd);
  }
}

/**
 * Verify a caller-supplied trusted root against a resolved inventory.
 *
 * @throws {InventoryUsageError} when the ROOT itself is unusable. A bad entry
 * is an observation, not a throw; a bad root means the question cannot be asked
 * at all.
 */
export function verifyTrustedInventory(root: string, inventory: readonly InventoryEntry[]): InventoryVerification {
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw new InventoryUsageError('root_not_absolute', `trusted root must be an absolute path: ${String(root)}`);
  }
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new InventoryUsageError('empty_inventory', 'an inventory must declare at least one entry');
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    throw new InventoryUsageError('root_missing', `trusted root is not readable: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  if (!lstatSync(realRoot).isDirectory()) {
    throw new InventoryUsageError('root_not_directory', `trusted root is not a directory: ${root}`);
  }

  const matched: string[] = [];
  const observations: InventoryObservation[] = [];
  const seen = new Set<string>();
  let bytesHashed = 0;

  const note = (path: string, problem: InventoryProblem, detail: string, expected: string | null, actual: string | null): void => {
    observations.push({ path, problem, expected, actual, detail });
  };

  for (const entry of inventory) {
    const declaredPath = entry?.path;
    if (!isSafeInventoryPath(declaredPath)) {
      note(String(declaredPath), 'invalid_path', 'not a safe relative POSIX path under the root', null, null);
      continue;
    }
    if (seen.has(declaredPath)) {
      note(declaredPath, 'duplicate_path', 'the same path is declared more than once', null, null);
      continue;
    }
    seen.add(declaredPath);

    const expected = entry.sha256;
    if (typeof expected !== 'string' || !SHA256_HEX.test(expected)) {
      note(declaredPath, 'invalid_digest', 'expected a lowercase 64-character hex SHA-256', null, null);
      continue;
    }

    const read = readEntry(realRoot, declaredPath);
    if ('problem' in read) {
      note(declaredPath, read.problem, read.detail, expected, null);
      continue;
    }

    // Guard against a component that resolved outside the root despite the
    // component-wise symlink refusal, for example a bind-style remount.
    let resolved: string;
    try {
      resolved = realpathSync(join(realRoot, declaredPath));
    } catch {
      note(declaredPath, 'unreadable', 'could not resolve the entry after reading it', expected, null);
      continue;
    }
    if (resolved !== join(realRoot, declaredPath) && !resolved.startsWith(realRoot + sep)) {
      note(declaredPath, 'escapes_root', `resolved outside the trusted root: ${resolved}`, expected, null);
      continue;
    }

    bytesHashed += read.bytes.byteLength;
    const actual = sha256Of(read.bytes);
    if (actual !== expected) {
      note(declaredPath, 'digest_mismatch', 'the file exists but its bytes differ from the inventory', expected, actual);
      continue;
    }
    matched.push(declaredPath);
  }

  observations.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.problem < b.problem ? -1 : a.problem > b.problem ? 1 : 0)));

  return {
    verified: observations.length === 0 && matched.length === inventory.length,
    root: realRoot,
    matched,
    observations,
    bytesHashed,
  };
}
