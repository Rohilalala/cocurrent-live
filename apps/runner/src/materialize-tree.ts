/**
 * Materialize one assembled tree from the RUNNER'S PRIVATE bare store into a
 * new private directory, ready to be mounted later.
 *
 * PREPARATORY host-side step. What it is not:
 *  - not a participant checkout: it never touches a participant worktree,
 *    index, ref or HEAD, and it writes only under a caller-supplied private
 *    storage parent;
 *  - not a process executor: no candidate program, filter, hook, checkout
 *    script or shell archive extraction is ever run. Raw blob bytes are copied;
 *  - not isolation, not a read-only mount and not approval. A directory that is
 *    suitable for mounting is still just a directory. A clean materialization
 *    is not semantic verification of anything.
 *
 * IDENTITY. The caller supplies a full hex object id of a tree. Symbolic
 * resolution is deliberately refused: a branch, tag or `HEAD^{tree}` can move
 * underneath a job between selection and materialization, and then the bytes on
 * disk no longer correspond to the identity the job recorded.
 *
 * STORAGE OWNERSHIP. The destination parent is caller-owned private runner
 * storage. It must not be mutated by a participant while this runs. Nothing
 * here provides a portable atomic guarantee against that; there is no openat
 * sandbox and none is claimed. Private storage is the boundary.
 *
 * Node builtins plus the existing bounded Git helpers. No dependency.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { git } from '../proof/git.mjs';
import { treeEntries } from '../proof/assembly.mjs';

/** Full hex object id. 40 for SHA-1, 64 for SHA-256 repositories. */
const FULL_OID = /^[a-f0-9]{40}$|^[a-f0-9]{64}$/;

/** The only regular-file modes the pilot supports. */
const SUPPORTED_MODES = new Set(['100644', '100755']);

/** Never written, whatever a tree claims. */
const CONTROL_SEGMENTS = new Set(['.git']);

export interface MaterializationLimits {
  /** Maximum number of blob entries. */
  readonly maxFiles: number;
  /** Maximum bytes for any single file. */
  readonly maxFileBytes: number;
  /** Maximum bytes across all files. */
  readonly maxTotalBytes: number;
}

export interface MaterializedFile {
  readonly path: string;
  readonly mode: '100644' | '100755';
  readonly oid: string;
  readonly size: number;
}

export interface Materialization {
  /** The tree identity that was materialized, preserved verbatim. */
  readonly tree: string;
  /** Absolute path of the newly created private directory. */
  readonly destination: string;
  readonly files: readonly MaterializedFile[];
  readonly fileCount: number;
  readonly totalBytes: number;
}

export class MaterializationError extends Error {
  public readonly code: string;
  /**
   * Set only when a failure happened AFTER the destination was created. The
   * directory is left in place for operator inspection and cleanup; it is never
   * reported as materialized, and nothing outside it is removed.
   */
  public readonly partialDirectory: string | null;
  constructor(code: string, message: string, partialDirectory: string | null = null) {
    super(message);
    this.name = 'MaterializationError';
    this.code = code;
    this.partialDirectory = partialDirectory;
  }
}

/** Safe relative POSIX path for a materialized entry. */
export function isSafeTreePath(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (candidate.includes('\0')) return false;
  if (candidate.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(candidate)) return false;
  if (candidate.startsWith('/') || isAbsolute(candidate)) return false;
  const segments = candidate.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  // A control directory anywhere in the path, not just at the root: writing
  // `sub/.git/config` is as unacceptable as writing `.git/config`.
  return !segments.some((s) => CONTROL_SEGMENTS.has(s.toLowerCase()));
}

function assertPositiveSafeInteger(value: unknown, label: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new MaterializationError('invalid_limit', `${label} must be a positive safe integer, got ${String(value)}`);
  }
}

/**
 * Validate the COMPLETE entry inventory before anything is written.
 *
 * Everything that can be known up front is checked up front, so a refusal never
 * leaves a half-written destination behind.
 */
function planEntries(store: string, tree: string, limits: MaterializationLimits): MaterializedFile[] {
  const entries = treeEntries(store, tree) as { mode: string; type: string; oid: string; path: string }[];

  if (entries.length > limits.maxFiles) {
    throw new MaterializationError('too_many_files',
      `tree holds ${entries.length} entries, limit is ${limits.maxFiles}`);
  }

  const planned: MaterializedFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const entry of entries) {
    if (!isSafeTreePath(entry.path)) {
      throw new MaterializationError('unsafe_path', `refusing unsafe tree path: ${JSON.stringify(entry.path)}`);
    }
    if (seen.has(entry.path)) {
      throw new MaterializationError('duplicate_path', `tree lists ${entry.path} more than once`);
    }
    seen.add(entry.path);

    // A gitlink lists as type `commit`; a symlink is mode 120000. Neither is a
    // regular file, and neither may be turned into one.
    if (entry.type !== 'blob') {
      throw new MaterializationError('unsupported_entry_type',
        `${entry.path} is a ${entry.type} entry (mode ${entry.mode}); only blobs are materialized`);
    }
    if (!SUPPORTED_MODES.has(entry.mode)) {
      throw new MaterializationError('unsupported_mode',
        `${entry.path} has unsupported mode ${entry.mode}; only 100644 and 100755 are supported`);
    }
    if (!FULL_OID.test(entry.oid)) {
      throw new MaterializationError('invalid_object_id', `${entry.path} has a malformed object id`);
    }

    const size = blobSize(store, entry.oid, entry.path);
    if (size > limits.maxFileBytes) {
      throw new MaterializationError('file_too_large',
        `${entry.path} is ${size} bytes, per-file limit is ${limits.maxFileBytes}`);
    }
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) {
      throw new MaterializationError('total_too_large',
        `tree exceeds the total limit of ${limits.maxTotalBytes} bytes at ${entry.path}`);
    }

    planned.push({ path: entry.path, mode: entry.mode as '100644' | '100755', oid: entry.oid, size });
  }

  // A file and a directory cannot occupy the same name. Git trees cannot
  // normally express this, but the destination is a real filesystem and the
  // check is cheap, so it is enforced rather than assumed.
  for (const candidate of seen) {
    let prefix = '';
    for (const segment of candidate.split('/').slice(0, -1)) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      if (seen.has(prefix)) {
        throw new MaterializationError('path_prefix_conflict',
          `${candidate} is nested under ${prefix}, which is itself a file entry`);
      }
    }
  }

  return planned;
}

function blobSize(store: string, oid: string, path: string): number {
  const raw = git(store, ['cat-file', '-s', oid]).stdout.toString('utf8').trim();
  const size = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new MaterializationError('invalid_object_size', `could not size ${path} (${oid})`);
  }
  return size;
}

/**
 * Materialize `tree` from `store` into a NEW directory under `destinationParent`.
 *
 * The destination is created exclusively: an existing directory is never
 * overwritten, reused or removed.
 */
export function materializeTree(options: {
  readonly store: string;
  readonly tree: string;
  readonly destinationParent: string;
  readonly destinationName: string;
  readonly limits: MaterializationLimits;
}): Materialization {
  const { store, tree, destinationParent, destinationName, limits } = options;

  if (typeof store !== 'string' || !isAbsolute(store)) {
    throw new MaterializationError('store_not_absolute', `private store must be an absolute path: ${String(store)}`);
  }
  if (typeof destinationParent !== 'string' || !isAbsolute(destinationParent)) {
    throw new MaterializationError('parent_not_absolute',
      `destination parent must be an absolute path: ${String(destinationParent)}`);
  }
  if (typeof destinationName !== 'string' || destinationName.length === 0
      || destinationName.includes('/') || destinationName.includes(sep)
      || destinationName === '.' || destinationName === '..') {
    throw new MaterializationError('invalid_destination_name',
      `destination name must be a single path segment: ${JSON.stringify(destinationName)}`);
  }
  // A full object id only. A branch, tag or HEAD^{tree} can move underneath the
  // job between selection and materialization.
  if (typeof tree !== 'string' || !FULL_OID.test(tree)) {
    throw new MaterializationError('tree_not_full_oid',
      `tree must be a full hex object id, not a symbolic name: ${String(tree)}`);
  }
  assertPositiveSafeInteger(limits?.maxFiles, 'limits.maxFiles');
  assertPositiveSafeInteger(limits?.maxFileBytes, 'limits.maxFileBytes');
  assertPositiveSafeInteger(limits?.maxTotalBytes, 'limits.maxTotalBytes');

  // The object must exist AND be a tree, established before anything is written.
  const typed = git(store, ['cat-file', '-t', tree], { allowed: [0, 1, 128] });
  const objectType = typed.stdout.toString('utf8').trim();
  if (typed.status !== 0 || objectType.length === 0) {
    throw new MaterializationError('object_missing', `object ${tree} is not present in the private store`);
  }
  if (objectType !== 'tree') {
    throw new MaterializationError('object_not_tree', `object ${tree} is a ${objectType}, not a tree`);
  }

  // Full inventory validation happens BEFORE the destination exists, so a
  // refusal cannot leave a partially written directory behind.
  const planned = planEntries(store, tree, limits);

  let destination: string;
  try {
    destination = join(destinationParent, destinationName);
    // Exclusive: EEXIST if anything is already there. Never overwrite or reuse.
    mkdirSync(destination, { recursive: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new MaterializationError('destination_exists',
        `destination already exists and will not be overwritten: ${join(destinationParent, destinationName)}`);
    }
    throw new MaterializationError('destination_unusable',
      `cannot create destination: ${code ?? String(error)}`);
  }

  let totalBytes = 0;
  try {
    for (const file of planned) {
      // Raw blob bytes. No filter, no hook, no checkout script, no archive
      // extraction, no shell.
      const bytes = git(store, ['cat-file', 'blob', file.oid], { maxBytes: limits.maxFileBytes + 1 }).stdout;
      if (bytes.byteLength !== file.size) {
        throw new MaterializationError('object_size_mismatch',
          `${file.path} read ${bytes.byteLength} bytes, tree declared ${file.size}`);
      }
      const target = join(destination, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      chmodSync(target, file.mode === '100755' ? 0o755 : 0o644);
      totalBytes += bytes.byteLength;
    }
  } catch (error) {
    // The partial directory is REPORTED, never silently deleted and never
    // presented as materialized. Cleanup stays an explicit operator decision so
    // nothing unrelated is destroyed.
    const detail = error instanceof MaterializationError ? error.message : String(error);
    throw new MaterializationError('materialization_failed',
      `materialization failed after the destination was created: ${detail}`, destination);
  }

  return { tree, destination, files: planned, fileCount: planned.length, totalBytes };
}
