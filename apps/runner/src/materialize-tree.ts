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
 * SYMBOLIC LINKS. Only one the starting commit already holds, relative and staying inside the tree,
 * is recreated, after every file is written. Nothing on the host reads or writes through it. A
 * target is resolved by the tree's own names; the disk, which may take two spellings for one name,
 * is then asked whether it finds a name there that the tree does not hold.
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
import {
  closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, symlinkSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { git, gitBatchBlobs } from '../proof/git.mjs';
import { stageBoundary, throwIfAborted } from './cooperative.ts';
import { treeEntries } from '../proof/assembly.mjs';

/** Full hex object id. 40 for SHA-1, 64 for SHA-256 repositories. */
const FULL_OID = /^[a-f0-9]{40}$|^[a-f0-9]{64}$/;

/** The only regular-file modes the pilot supports. */
const SUPPORTED_MODES = new Set(['100644', '100755']);

/** A symbolic link, recreated only when the starting commit holds the very same one. */
const SYMLINK_MODE = '120000';
const MAX_LINK_BYTES = 4096;
/** Links followed while resolving one target; Linux itself gives up at 40. */
const MAX_LINK_HOPS = 40;
/** Links a project may hold, and parts of their targets walked in all: resolving is work done here. */
const MAX_LINKS = 4096;
const MAX_LINK_STEPS = 1_000_000;
const STEPS_BETWEEN_YIELDS = 10_000;
/** Objects sized between yields, and entries checked between yields. */
const RESOLVE_BATCH_SIZE = 4096;
const VERIFY_BATCH_SIZE = 512;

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
  readonly mode: '100644' | '100755' | '120000';
  readonly oid: string;
  readonly size: number;
}

export interface Materialization {
  /** The tree identity that was materialized, preserved verbatim. */
  readonly tree: string;
  /** Absolute path of the newly created private directory. */
  readonly destination: string;
  /** Every entry written, symbolic links (mode 120000) included. */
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
type TreeEntry = {
  mode: string; type: string; oid: string; path: string | null; pathBytes: Buffer; pathValid: boolean;
};

interface Links {
  /** Target by path. */
  readonly targets: Map<string, string>;
  /** Names a target goes through that the tree does not hold, each with the link that used it. */
  readonly unheld: Map<string, string>;
}

function* planEntries(
  store: string, tree: string, limits: MaterializationLimits, baseline: string | undefined,
): Generator<number, { planned: MaterializedFile[]; links: Links }, undefined> {
  const entries = treeEntries(store, tree) as TreeEntry[];

  if (entries.length > limits.maxFiles) {
    throw new MaterializationError('too_many_files',
      `the project has ${entries.length} files and at most ${limits.maxFiles} can be checked; `
      + 'whoever maintains the project needs to remove files from the starting commit');
  }

  // Links the starting commit holds, as `path NUL object`. Anything else named a link was put
  // there, moved or changed by a saved change.
  const baselineLinks = new Set(baseline === undefined || !entries.some((e) => e.mode === SYMLINK_MODE)
    ? [] : (treeEntries(store, baseline) as TreeEntry[])
      .filter((e) => e.mode === SYMLINK_MODE).map((e) => `${e.path}\0${e.oid}`));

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
        `${entryPath} is a Git submodule, which cannot be checked; whoever maintains the project needs to `
        + 'commit the files themselves in its place and set the room to that starting commit');
    }
    if (entry.mode === SYMLINK_MODE && baseline !== undefined) {
      if (!baselineLinks.has(`${entryPath}\0${entry.oid}`)) {
        throw new MaterializationError('symlink_changed',
          `${entryPath} is a symbolic link that a saved change added, moved or changed; `
          + 'only links already in the starting commit can be checked, so the participant needs to undo it');
      }
    } else if (!SUPPORTED_MODES.has(entry.mode)) {
      throw new MaterializationError('unsupported_mode',
        `${entryPath} is not a regular file (mode ${entry.mode}) and cannot be checked`);
    }
    if (!FULL_OID.test(entry.oid)) {
      throw new MaterializationError('invalid_object_id', `${entryPath} has a malformed object id`);
    }
  }

  const objects = yield* resolveObjects(store, entries.map((e) => e.oid));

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
        `${entryPath} is ${size} bytes and at most ${limits.maxFileBytes} can be checked per file; `
        + 'whoever added it needs to remove or shrink it');
    }
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) {
      throw new MaterializationError('total_too_large',
        `the project is larger than the ${limits.maxTotalBytes} bytes that can be checked (reached at ${entryPath}); `
        + 'whoever maintains the project needs to remove large files');
    }

    planned.push({ path: entryPath, mode: entry.mode as MaterializedFile['mode'], oid: entry.oid, size });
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

  return { planned, links: yield* planLinks(store, planned) };
}

/**
 * The target of every link, each one checked to be relative and to stay inside this tree. A link to
 * something that is not there (renamed or removed since, say) is harmless: nothing is written after
 * the links are made, and the project's files are mounted read-only.
 */
function* planLinks(
  store: string, planned: readonly MaterializedFile[],
): Generator<number, Links, undefined> {
  const links = new Map<string, string>();
  const unheld = new Map<string, string>();
  const linked = planned.filter((f) => f.mode === SYMLINK_MODE);
  if (linked.length === 0) return { targets: links, unheld };
  if (linked.length > MAX_LINKS) {
    throw new MaterializationError('too_many_links',
      `the project holds ${linked.length} symbolic links and at most ${MAX_LINKS} can be checked; `
      + 'whoever maintains the project needs to remove some and set the room to that starting commit');
  }
  const oversize = linked.find((f) => f.size > MAX_LINK_BYTES);
  if (oversize !== undefined) refuse(oversize.path, 'has a target too long to be a path');
  yield* gitBatchBlobs(store, linked, (index, bytes) => {
    const { path } = linked[index] as MaterializedFile;
    const target = bytes?.toString('utf8') ?? '';
    if (target === '' || target.includes('\0') || !Buffer.from(target, 'utf8').equals(bytes as Buffer)) {
      refuse(path, 'has a target that is not a readable path');
    }
    if (target.startsWith('/')) refuse(path, 'points at an absolute path');
    links.set(path, target);
  });

  const held = new Set<string>();
  for (const file of planned) {
    for (let at = file.path; at !== '.' && !held.has(at); at = dirname(at)) held.add(at);
  }
  let steps = 0;
  // Resolved the way the kernel does it: `..` applies to where a link led, not to how it is spelled.
  // A part that is no link is taken as an ordinary folder, whether or not it exists.
  for (const [path, target] of links) {
    const at = path.split('/').slice(0, -1);
    const pending = target.split('/').toReversed(); // the next part is the last
    let hops = 0;
    while (pending.length > 0) {
      if ((steps += 1) > MAX_LINK_STEPS) {
        throw new MaterializationError('links_too_tangled',
          `the project's symbolic links lead through one another too much to be checked (reached at ${path}); `
          + 'whoever maintains the project needs to simplify them and set the room to that starting commit');
      }
      if (steps % STEPS_BETWEEN_YIELDS === 0) yield steps;
      const segment = pending.pop() as string;
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        if (at.pop() === undefined) refuse(path, 'leaves the project');
        continue;
      }
      const next = at.length === 0 ? segment : `${at.join('/')}/${segment}`;
      const through = links.get(next);
      if (through !== undefined) {
        if ((hops += 1) > MAX_LINK_HOPS) refuse(path, 'goes round in a loop');
        pending.push(...through.split('/').toReversed());
        continue;
      }
      if (!held.has(next)) unheld.set(next, path);
      at.push(segment);
    }
    const end = at.join('/');
    if (end === '' || path.startsWith(`${end}/`)) refuse(path, 'points at a folder that contains it, which is a loop');
  }
  return { targets: links, unheld };
}

function refuse(path: string, why: string): never {
  throw new MaterializationError('unsafe_symlink',
    `${path} is a symbolic link that ${why}; whoever maintains the project needs to make it a relative link `
    + 'to something inside the project, or remove it, and set the room to that starting commit');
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
function* resolveObjects(
  store: string, oids: readonly string[],
): Generator<number, Map<string, { type: string; size: number }>, undefined> {
  const resolved = new Map<string, { type: string; size: number }>();
  const unique = [...new Set(oids)];
  // In batches: sizing 50,000 objects in one call held the event loop for about two seconds.
  for (let from = 0; from < unique.length; from += RESOLVE_BATCH_SIZE) {
    if (from > 0) yield from;
    const out = git(store, ['cat-file', '--batch-check'], {
      input: `${unique.slice(from, from + RESOLVE_BATCH_SIZE).join('\n')}\n`,
    }).stdout.toString('utf8');
    for (const line of out.split('\n')) {
      if (line.length === 0) continue;
      const [oid, type, size] = line.split(' ');
      if (type === undefined || type === 'missing') {
        throw new MaterializationError('object_missing', `object ${oid} is not present in the private store`);
      }
      resolved.set(oid as string, { type: type as string, size: Number.parseInt(size as string, 10) });
    }
  }
  return resolved;
}

/** Every non-directory actually present under `root`, as relative POSIX paths. Links are not followed. */
function walkMaterialized(root: string, rel = '', found: string[] = []): string[] {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkMaterialized(root, next, found);
    else found.push(next);
  }
  return found;
}

/**
 * Confirm the destination holds EXACTLY the planned inventory: same paths, same
 * sizes, same modes, same link targets, nothing extra and nothing missing.
 *
 * This is the backstop for filesystem aliasing that exclusive creation cannot
 * catch on its own, such as two entries whose parent directories collapse to
 * one directory.
 */
function* verifyMaterialized(
  destination: string, planned: readonly MaterializedFile[], links: Links,
): Generator<number, void, undefined> {
  const onDisk = walkMaterialized(destination).toSorted();
  const expected = planned.map((f) => f.path).toSorted();
  const differs = onDisk.findIndex((p, i) => p !== expected[i]);
  if (onDisk.length !== expected.length || differs !== -1) {
    throw new MaterializationError('inventory_mismatch',
      `materialized inventory does not match the plan; expected ${expected.length} paths and found ${onDisk.length}, `
      + `first difference: ${JSON.stringify(onDisk[differs] ?? expected[onDisk.length] ?? null)}`);
  }
  for (const [index, file] of planned.entries()) {
    if (index % VERIFY_BATCH_SIZE === 0) yield index;
    const target = join(destination, file.path);
    const stat = lstatSync(target);
    if (file.mode === SYMLINK_MODE) {
      if (!stat.isSymbolicLink() || readlinkSync(target) !== links.targets.get(file.path)) {
        throw new MaterializationError('inventory_mismatch', `${file.path} is not the planned link after writing`);
      }
      continue;
    }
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
  let asked = 0;
  for (const [name, link] of links.unheld) {
    if ((asked += 1) % VERIFY_BATCH_SIZE === 0) yield asked;
    let there = false;
    try {
      there = lstatSync(join(destination, name), { throwIfNoEntry: false }) !== undefined;
    } catch { /* below a file, or too long to be a name */ }
    if (there) refuse(link, `spells ${name} differently from the name the project holds`);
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
  { targets: links }: Links,
  limits: MaterializationLimits,
  addBytes: (written: number) => void,
): Generator<number, void, undefined> {
  // Every directory, links' parents included, exists before the first link does, so nothing is
  // ever created through one.
  const made = new Set<string>();
  const makeParent = (target: string): void => {
    const parent = dirname(target);
    if (made.has(parent)) return;
    mkdirSync(parent, { recursive: true });
    made.add(parent);
  };
  const regular = planned.filter((file) => file.mode !== SYMLINK_MODE);
  yield* gitBatchBlobs(
    store,
    regular,
    (index: number, bytes: Buffer | null) => {
      const file = regular[index] as MaterializedFile;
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
      makeParent(target);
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
        fchmodSync(fd, file.mode === '100755' ? 0o755 : 0o644);
      } finally {
        closeSync(fd);
      }
      addBytes(bytes.byteLength);
    },
  );

  // Links come last: no file is written or read through one on the host.
  for (const path of links.keys()) makeParent(join(destination, path));
  for (const [path, target] of links) {
    try {
      symlinkSync(target, join(destination, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new MaterializationError('destination_path_collision',
          `${path} collides with an already written entry on this filesystem; `
          + 'two distinct tree names alias to one path here');
      }
      throw error;
    }
    addBytes(Buffer.byteLength(target, 'utf8'));
  }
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
  /** The starting commit or tree. Without it every symbolic link is refused. */
  readonly baseline?: string;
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
  const { store, tree, destinationParent, destinationName, limits, baseline } = options;

  if (typeof store !== 'string' || !isAbsolute(store)) {
    throw new MaterializationError('store_not_absolute', 'private store must be an absolute path');
  }
  if (typeof destinationParent !== 'string' || !isAbsolute(destinationParent)) {
    throw new MaterializationError('parent_not_absolute', 'destination parent must be an absolute path');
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
  if (baseline !== undefined && !FULL_OID.test(baseline)) {
    throw new MaterializationError('tree_not_full_oid', `baseline must be a full hex object id: ${String(baseline)}`);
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
  const { planned, links } = yield* planEntries(store, tree, limits, baseline);

  let destination: string;
  try {
    destination = join(destinationParent, destinationName);
    // Exclusive: EEXIST if anything is already there. Never overwrite or reuse.
    mkdirSync(destination, { recursive: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new MaterializationError('destination_exists', 'the candidate folder already exists and will not be '
        + 'overwritten; the operator needs to clear the work folder');
    }
    throw new MaterializationError('destination_unusable',
      `the server could not make the candidate folder (${code ?? 'unknown error'}); the operator needs to look at the server`);
  }

  let totalBytes = 0;
  try {
    // Blob content arrives in batched reads rather than one spawn per file.
    // Results are delivered in PLANNED ORDER, one per requested entry, so two
    // paths sharing an object id still each get their own write.
    yield* writeMaterializedFiles(store, destination, planned, links, limits, (written) => {
      totalBytes += written;
    });

    // M2: the plan is not evidence. Verify what is ACTUALLY on disk before
    // reporting success, so an alias that slipped past exclusive creation (for
    // example two entries whose parent DIRECTORIES alias) cannot be reported as
    // a complete materialization.
    yield* verifyMaterialized(destination, planned, links);
  } catch (error) {
    // The partial directory is REPORTED, never silently deleted and never
    // presented as materialized. Cleanup stays an explicit operator decision so
    // nothing unrelated is destroyed.
    // An error code and not the error's words, which name paths on the server.
    const detail = error instanceof MaterializationError ? error.message
      : `${(error as NodeJS.ErrnoException).code ?? 'unknown error'}; the operator needs to look at the server`;
    // A link the disk shows to be spelled otherwise is a refusal of the project, not of the server.
    const failure = error instanceof MaterializationError && error.code === 'unsafe_symlink'
      ? new MaterializationError(error.code, error.message, destination)
      : new MaterializationError('materialization_failed',
        `the project's files could not be written on the server: ${detail}`, destination);
    failure.cause = error;
    throw failure;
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
