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
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { git, gitBatchBlobs } from '../proof/git.mjs';
import { stageBoundary, throwIfAborted } from './cooperative.ts';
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
  const entries = treeEntries(store, tree) as {
    mode: string; type: string; oid: string; path: string | null; pathBytes: Buffer; pathValid: boolean;
  }[];

  if (entries.length > limits.maxFiles) {
    throw new MaterializationError('too_many_files',
      `tree holds ${entries.length} entries, limit is ${limits.maxFiles}`);
  }

  // M1: a name that is not valid UTF-8 has no representable form here. Writing
  // it after replacement would create a file the tree never named, so it is
  // refused before the destination exists. This is a LOCAL restriction of this
  // preparatory materializer, not a wire-policy change.
  for (const entry of entries) {
    if (!entry.pathValid) {
      throw new MaterializationError('unrepresentable_path',
        `tree entry name is not valid UTF-8 and cannot be materialized: raw bytes ${entry.pathBytes.toString('hex')}`);
    }
  }

  // Structural refusals first, so they never depend on whether a referenced
  // object happens to exist: a gitlink is an unsupported entry type whether or
  // not its commit is present in this store.
  const seen = new Set<string>();
  for (const entry of entries) {
    const entryPath = entry.path as string;
    if (!isSafeTreePath(entryPath)) {
      throw new MaterializationError('unsafe_path', `refusing unsafe tree path: ${JSON.stringify(entryPath)}`);
    }
    if (seen.has(entryPath)) {
      throw new MaterializationError('duplicate_path', `tree lists ${entryPath} more than once`);
    }
    seen.add(entryPath);
    // A gitlink lists as type `commit`; a symlink is mode 120000. Neither is a
    // regular file, and neither may be turned into one.
    if (entry.type !== 'blob') {
      throw new MaterializationError('unsupported_entry_type',
        `${entryPath} is a ${entry.type} entry (mode ${entry.mode}); only blobs are materialized`);
    }
    if (!SUPPORTED_MODES.has(entry.mode)) {
      throw new MaterializationError('unsupported_mode',
        `${entryPath} has unsupported mode ${entry.mode}; only 100644 and 100755 are supported`);
    }
    if (!FULL_OID.test(entry.oid)) {
      throw new MaterializationError('invalid_object_id', `${entryPath} has a malformed object id`);
    }
  }

  const objects = resolveObjects(store, entries.map((e) => e.oid));

  const planned: MaterializedFile[] = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const entryPath = entry.path as string;

    // M3: the OBJECT's real type, not the type inferred from the tree record.
    const object = objects.get(entry.oid);
    if (object === undefined) {
      throw new MaterializationError('object_missing', `object ${entry.oid} for ${entryPath} is not present`);
    }
    if (object.type !== 'blob') {
      throw new MaterializationError('object_not_blob',
        `${entryPath} is recorded as a blob but object ${entry.oid} is a ${object.type}`);
    }
    const size = object.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new MaterializationError('invalid_object_size', `could not size ${entryPath} (${entry.oid})`);
    }
    if (size > limits.maxFileBytes) {
      throw new MaterializationError('file_too_large',
        `${entryPath} is ${size} bytes, per-file limit is ${limits.maxFileBytes}`);
    }
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) {
      throw new MaterializationError('total_too_large',
        `tree exceeds the total limit of ${limits.maxTotalBytes} bytes at ${entryPath}`);
    }

    planned.push({ path: entryPath, mode: entry.mode as '100644' | '100755', oid: entry.oid, size });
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

/**
 * Resolve the ACTUAL type and size of every referenced object in one call.
 *
 * `ls-tree` reports a type derived from the tree record's mode, not from the
 * object itself, so a mode-100644 entry pointing at a tree still lists as
 * `blob`. Sizing it alone succeeds too, because every object has a size. Only
 * the object's real type distinguishes them, and it must be known BEFORE the
 * destination is created.
 */
function resolveObjects(store: string, oids: readonly string[]): Map<string, { type: string; size: number }> {
  const resolved = new Map<string, { type: string; size: number }>();
  if (oids.length === 0) return resolved;
  const unique = [...new Set(oids)];
  const out = git(store, ['cat-file', '--batch-check'], {
    input: `${unique.join('\n')}\n`,
    maxBytes: 1 << 20,
  }).stdout.toString('utf8');
  for (const line of out.split('\n')) {
    if (line.length === 0) continue;
    const [oid, type, size] = line.split(' ');
    if (type === undefined || type === 'missing') {
      throw new MaterializationError('object_missing', `object ${oid} is not present in the private store`);
    }
    resolved.set(oid as string, { type: type as string, size: Number.parseInt(size as string, 10) });
  }
  return resolved;
}

/** Every regular file actually present under `root`, as relative POSIX paths. */
function walkMaterialized(root: string, rel = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...walkMaterialized(root, next));
    else found.push(next);
  }
  return found;
}

/**
 * Confirm the destination holds EXACTLY the planned inventory: same paths, same
 * sizes, same modes, nothing extra and nothing missing.
 *
 * This is the backstop for filesystem aliasing that exclusive creation cannot
 * catch on its own, such as two entries whose parent directories collapse to
 * one directory.
 */
function verifyMaterialized(destination: string, planned: readonly MaterializedFile[]): void {
  const onDisk = walkMaterialized(destination).toSorted();
  const expected = planned.map((f) => f.path).toSorted();
  if (onDisk.length !== expected.length || onDisk.some((p, i) => p !== expected[i])) {
    throw new MaterializationError('inventory_mismatch',
      `materialized inventory does not match the plan; expected ${expected.length} paths `
      + `${JSON.stringify(expected)} but found ${onDisk.length} ${JSON.stringify(onDisk)}`);
  }
  for (const file of planned) {
    const target = join(destination, file.path);
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new MaterializationError('inventory_mismatch', `${file.path} is not a regular file after writing`);
    }
    if (stat.size !== file.size) {
      throw new MaterializationError('inventory_mismatch',
        `${file.path} is ${stat.size} bytes on disk, plan declared ${file.size}`);
    }
    const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
    if (mode !== file.mode) {
      throw new MaterializationError('inventory_mismatch',
        `${file.path} has mode ${mode} on disk, plan declared ${file.mode}`);
    }
  }
}

/**
 * Write every planned entry, reading blob content in bounded batches.
 *
 * Extracted as a GENERATOR so the synchronous and the interruptible entry
 * points share ONE implementation of the write and its safety checks. It yields
 * after each batched read: the synchronous caller drains it, the interruptible
 * caller yields to the event loop and checks for cancellation at each yield.
 */
function* writeMaterializedFiles(
  store: string,
  destination: string,
  planned: readonly MaterializedFile[],
  limits: MaterializationLimits,
  addBytes: (written: number) => void,
): Generator<number, void, undefined> {
  yield* gitBatchBlobs(
    store,
    planned.map((file) => ({ oid: file.oid, size: file.size })),
    (index: number, bytes: Buffer | null) => {
      const file = planned[index] as MaterializedFile;
      // Raw blob bytes. No filter, no hook, no checkout script, no archive
      // extraction, no shell.
      if (bytes === null) {
        throw new MaterializationError('object_missing',
          `${file.path} references object ${file.oid}, which is not present in the private store`);
      }
      if (bytes.byteLength !== file.size) {
        throw new MaterializationError('object_size_mismatch',
          `${file.path} read ${bytes.byteLength} bytes, tree declared ${file.size}`);
      }
      if (bytes.byteLength > limits.maxFileBytes) {
        throw new MaterializationError('file_too_large',
          `${file.path} is ${bytes.byteLength} bytes, per-file limit is ${limits.maxFileBytes}`);
      }
      const target = join(destination, file.path);
      mkdirSync(dirname(target), { recursive: true });
      // M2: EXCLUSIVE creation. Two tree names that are distinct to Git can
      // alias to one filesystem name (case folding, Unicode normalization), and
      // a plain write would silently let the second entry overwrite the first
      // while both were still reported as materialized. O_EXCL turns that into
      // an explicit failure instead.
      let fd: number;
      try {
        fd = openSync(target, 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new MaterializationError('destination_path_collision',
            `${file.path} collides with an already written entry on this filesystem; `
            + 'two distinct tree names alias to one path here');
        }
        throw error;
      }
      try {
        writeSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
      chmodSync(target, file.mode === '100755' ? 0o755 : 0o644);
      addBytes(bytes.byteLength);
    },
  );
}

/**
 * Materialize `tree` from `store` into a NEW directory under `destinationParent`.
 *
 * The destination is created exclusively: an existing directory is never
 * overwritten, reused or removed.
 */
interface MaterializeOptions {
  readonly store: string;
  readonly tree: string;
  readonly destinationParent: string;
  readonly destinationName: string;
  readonly limits: MaterializationLimits;
}

/**
 * The whole materialization, as a generator that yields at each batched-read
 * boundary.
 *
 * Both entry points below drive THIS, so validation, refusals, exclusive
 * creation, the final on-disk inventory check and the reported partial
 * directory exist once and cannot drift between a sync and an async copy.
 */
function* materializeSteps(options: MaterializeOptions): Generator<number, Materialization, undefined> {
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
    // Blob content arrives in batched reads rather than one spawn per file.
    // Results are delivered in PLANNED ORDER, one per requested entry, so two
    // paths sharing an object id still each get their own write.
    yield* writeMaterializedFiles(store, destination, planned, limits, (written) => {
      totalBytes += written;
    });

    // M2: the plan is not evidence. Verify what is ACTUALLY on disk before
    // reporting success, so an alias that slipped past exclusive creation (for
    // example two entries whose parent DIRECTORIES alias) cannot be reported as
    // a complete materialization.
    verifyMaterialized(destination, planned);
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

/**
 * Materialize synchronously. Unchanged public behaviour: the generator is
 * drained without ever returning to the event loop.
 */
export function materializeTree(options: MaterializeOptions): Materialization {
  const steps = materializeSteps(options);
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

/**
 * Materialize interruptibly.
 *
 * Observably identical to `materializeTree` -- same plan, same refusals, same
 * exclusive creation, same final inventory check, same reported partial
 * directory -- because it drives the same generator. The difference is that the
 * event loop is handed back after every batched read, so timers and incoming
 * requests keep running and an AbortSignal delivered by another task is
 * actually observed while preparation is still in progress.
 *
 * Cancellation throws `PreparationCancelledError` and stops further writes. The
 * partial destination is reported, never silently deleted and never presented
 * as a materialization.
 */
export async function materializeTreeInterruptible(
  options: MaterializeOptions & { readonly signal?: AbortSignal },
): Promise<Materialization> {
  const { signal } = options;
  throwIfAborted(signal, 'materialization');
  const steps = materializeSteps(options);
  let step = steps.next();
  while (step.done !== true) {
    await stageBoundary(signal, 'materialization');
    step = steps.next();
  }
  return step.value;
}
