/**
 * Trusted runner: submitted manifests -> private assembly -> exact
 * materialization -> trusted verification -> REAL container execution.
 *
 * The operator writes the check profile and the approver approves it by digest. The gate below
 * (`checkProfileViolation`) accepts any profile of a shape that can be run safely: one trusted
 * harness file, a digest-pinned image, fixed isolation and bounded limits, and a `check.json` that
 * can be run when the trusted folder has one. The public profile schema carries the same shape as
 * its trusted-harness variant. With a `check.json` the project is laid out here (check-file.ts) and
 * mounted read-only; without one the assembled tree is.
 *
 * What it returns are PROCESS FACTS from a trusted harness executed inside a
 * container. A candidate package script, a candidate-written result file or a
 * terminal line is never accepted as a substitute. Current-versus-historical
 * projection and criterion coverage belong to C1 and Priyanshu, not here.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { createPrivateStore, importBaselineInterruptible, assemble, writeSnapshotCommitInterruptible, comparePathsByCodePoint, AdmissionError } from '../proof/assembly.mjs';
import { materializeTreeInterruptible, MaterializationError } from './materialize-tree.ts';
import { isSafeInventoryPath, unlistedEntries, verifyTrustedInventoryInterruptible } from './trusted-inventory.ts';
import { PreparationCancelledError, stageBoundary } from './cooperative.ts';
import { LayoutError, layOut, makeFolders, readCheckFile, type CheckFile, type PathList, type Unchecked, unchecked } from './check-file.ts';

export type DemoStatus =
  | 'passed' | 'failed' | 'conflict' | 'setup_required' | 'incomplete' | 'cancelled';

export interface DemoCheckResult {
  readonly checkId: string;
  readonly result: 'passed' | 'failed' | 'incomplete' | 'cancelled';
  readonly exitCode: number | null;
  readonly termination?: string;
}

export interface DemoRunResult {
  readonly candidateDigest: string;
  readonly attemptId: string;
  readonly status: DemoStatus;
  readonly checks: readonly DemoCheckResult[];
  readonly logs: string;
  readonly assembledTree?: string;
  readonly setupReason?: string;
  /** Why a check that ran did not pass, or that the saved work could not be combined. In words. */
  readonly reason?: string;
  /** A conflict: at most 20 of the files that clash, with the sessions whose saved work touches each. */
  readonly clashes?: readonly { readonly path: string; readonly sessions: readonly string[] }[];
  readonly moreClashes?: number;
  /** With `keepPrinted`, for a check that ran and did not pass: what it printed, NOT yet cleaned. */
  readonly printed?: Printed;
  /** The container could not be removed, and which one that is. For the operator. */
  readonly cleanupFailed?: boolean;
  readonly containerId?: string;
  /**
   * With a check.json only. What a participant saved, changed or deleted that the check did not
   * look at: a run that would have passed is `incomplete` with this, and covers nothing.
   */
  readonly leftOut?: PathList;
  /**
   * With a check.json only. Saved files that were not looked at because the operator's protected
   * ones, or what the check built, were used instead.
   */
  readonly replaced?: PathList;
}

/** `end` is null when `start` is everything; otherwise what lay between the two was not kept. */
export interface Printed {
  readonly start: Buffer;
  readonly end: Buffer | null;
}

export interface DemoSnapshotInput {
  readonly manifest: unknown;
  readonly blobsDir: string;
}

export interface DemoRunOptions {
  readonly job: Record<string, unknown>;
  readonly attemptId: string;
  readonly snapshots: readonly DemoSnapshotInput[];
  readonly baselineRepository: string;
  readonly privateRoot: string;
  readonly trustedRoot: string;
  readonly profile: Record<string, unknown>;
  readonly imageRef: string;
  /** Per-file trusted inventory from the coordinator's recorded preparation. */
  readonly trustedInventory?: readonly { path: string; sha256: string }[];
  readonly signal?: AbortSignal;
  /** `key=value` put on the container, so its owner can find it after a crash. */
  readonly containerLabel?: string;
  /** Return `printed`. Only for a caller that cleans it before it goes anywhere (checks.ts). */
  readonly keepPrinted?: boolean;
  /** Injected only by tests that must not start a container. Never in the demo path. */
  readonly containerRunner?: (plan: ContainerPlan, signal?: AbortSignal) => ContainerOutcome | Promise<ContainerOutcome>;
}

export interface ContainerPlan {
  readonly platform: string;
  readonly imageRef: string;
  readonly createArgv: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /** Grace spent ONCE between stop and kill. */
  readonly graceMs: number;
}

export interface ContainerOutcome {
  readonly started: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly termination: string | null;
  readonly truncated: boolean;
  readonly containerId: string | null;
  readonly cleanupFailed: boolean;
  readonly printed?: Printed;
  /** The kernel killed a process of the container for lack of memory. */
  readonly outOfMemory?: boolean;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Official Node 24.20.0 bookworm-slim platform manifests; not OCI index digests. */
export const DEMO_NODE_IMAGES: Readonly<Record<string, string>> = Object.freeze({
  'linux/arm64': 'sha256:e9b5516b06baeaea9a8e65a7aec6a85fbb960a30b52b66968f2c8092b3e2a3eb',
  'linux/amd64': 'sha256:6642ef280aebc09c4541bee0b15c9f89f0f3f3c247ddee79ae1d37eddfdcbbaa',
});

/** Compare observed Docker metadata; this helper does not itself inspect a host. */
export function demoRuntimeViolation(platform: string, daemon: string, image: string): string | null {
  const normalizedDaemon = daemon.trim().replace(/\/aarch64$/, '/arm64').replace(/\/x86_64$/, '/amd64');
  if (!Object.hasOwn(DEMO_NODE_IMAGES, platform)) {
    return `unsupported platform ${platform}; the operator needs to use ${Object.keys(DEMO_NODE_IMAGES).join(' or ')}`;
  }
  if (normalizedDaemon !== platform) {
    return `the server's Docker daemon runs ${normalizedDaemon || 'an unknown platform'} and the check asks for `
      + `${platform}; the operator needs to write the check for the server's platform`;
  }
  if (image.trim() !== platform) {
    return `the check image is built for ${image.trim()} and the check asks for ${platform}; `
      + 'the operator needs to build the image for that platform';
  }
  return null;
}

/** A UTF-8 prefix that never splits a code point or exceeds its byte budget. */
function utf8Prefix(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function publicLogs(stdout: string, stderr: string, maxBytes: number, truncated = false, cleanupFailed = false): string {
  const body = [stdout, stderr].filter((s) => s.length > 0).join('\n');
  const cleanup = cleanupFailed ? '\n[container cleanup did not complete; see the owned container id]' : '';
  const clipped = truncated || Buffer.byteLength(body + cleanup, 'utf8') > maxBytes;
  const suffix = (clipped ? '\n[output truncated at the configured cap]' : '') + cleanup;
  // Very small caller budgets still have an explicit clipping indication.
  if (Buffer.byteLength(suffix, 'utf8') > maxBytes) return maxBytes >= 11 ? '[truncated]' : '!';
  return utf8Prefix(body, maxBytes - Buffer.byteLength(suffix, 'utf8')) + suffix;
}

export class DemoRunnerError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DemoRunnerError';
    this.code = code;
  }
}

/** Canonical JSON per docs/CONTRACTS.md: sorted keys, no whitespace, integers only. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new TypeError(`non-integer number: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).toSorted().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported canonical type: ${typeof value}`);
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Candidate identity, matching the shared `candidateDigest(job)` pre-image.
 *
 * A RunnerJob carries no candidateDigest property; it is DERIVED. Participants
 * are ordered by sessionId because ordering is part of the identity contract.
 */
export function demoCandidateDigest(job: Record<string, unknown>): string {
  const participants = ([...(job.participants as Record<string, unknown>[] ?? [])])
    .toSorted((a, b) => String(a.sessionId) < String(b.sessionId) ? -1 : String(a.sessionId) > String(b.sessionId) ? 1 : 0)
    .map((p) => ({ sessionId: p.sessionId, manifestHash: p.manifestHash, sequence: p.sequence }));
  return sha256Hex(Buffer.from(canonicalJson({
    policyVersion: job.policyVersion,
    projectId: job.projectId,
    epochId: job.epochId,
    baseCommit: job.baseCommit,
    specRevision: job.specRevision,
    checkProfileDigest: job.checkProfileDigest,
    runnerImageDigest: job.runnerImageDigest,
    imageIdentityKind: job.imageIdentityKind,
    participants,
  }), 'utf8'));
}

/**
 * Canonical pre-image of a check profile.
 *
 * Narrowly labelled equivalent of the reviewed
 * packages/contracts/src/runnerjob.ts checkProfilePreImage, kept here because
 * this branch does not adopt the shared package. Parity is asserted against the
 * published digest 0ad2f4fe4d1a87cc879afd2cfee967deff5a9c34ab4691d666a571440298f387
 * by test: command sequence order preserved, argv order semantic, acceptanceIds
 * ordered as a set by code point, and every execution limit bound.
 */
export function demoCheckProfilePreImage(profile: Record<string, unknown>): string {
  const commands = (profile.commands as Record<string, unknown>[]).map((c) => ({
    checkId: c.checkId,
    executable: c.executable,
    argv: [...(c.argv as string[])],
    cwd: c.cwd,
    acceptanceIds: [...(c.acceptanceIds as string[])]
      .toSorted((a, b) => comparePathsByCodePoint(a, b)),
  }));
  return canonicalJson({
    schemaVersion: profile.schemaVersion,
    profileId: profile.profileId,
    runnerImageDigest: profile.runnerImageDigest,
    fixtureDigest: profile.fixtureDigest,
    commands,
    limits: { ...(profile.limits as Record<string, unknown>) },
  });
}

/** Lowercase hex SHA-256 of the check-profile pre-image. */
export function demoCheckProfileDigest(profile: Record<string, unknown>): string {
  return sha256Hex(Buffer.from(demoCheckProfilePreImage(profile), 'utf8'));
}

/**
 * The smallest and largest value of every limit a check may ask for. The same numbers are in
 * specs/check-profile.schema.json (`containerLimits`), and a test compares the two.
 */
export const CHECK_LIMIT_RANGES = Object.freeze({
  timeoutMs: [1, 600_000],
  maxOutputBytes: [1, 1 << 20],
  memoryBytes: [6 * 2 ** 20, 4 * 2 ** 30],
  cpus: [1, 4],
  pids: [1, 1024],
  tmpfsBytes: [4096, 2 * 2 ** 30],
} as const);

/** What isolates the container. A check states these and cannot change them. */
const ISOLATION = Object.freeze({
  network: 'none', user: '1000:1000',
  readOnlyRootfs: 'true', capDrop: 'ALL', noNewPrivileges: 'true',
  candidateMount: 'read-only', trustedMount: 'read-only',
});

const NAME = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const HARNESS = /^\/checks\/(?!.*\.\.)[A-Za-z0-9._/-]+\.mjs$/;

const operator = (what: string): string => `the check ${what}; the operator needs to change the check file`
  + ' and the approver needs to approve it again';

/** The trusted file that makes the runner lay the project out. */
const CHECK_FILE = 'check.json';

/** Where the protected files lie in the project, by their path in the trusted folder. */
const guardedPaths = (inventory: readonly { path: string }[]): string[] =>
  inventory.filter((file) => file.path.startsWith('protected/')).map((file) => file.path.slice('protected/'.length));

/** The check.json of a trusted folder, or why it cannot be run; null when the folder has none. */
function readTrustedCheck(
  inventory: readonly { path: string; sha256: string }[], content: Buffer | string | undefined,
): CheckFile | string | null {
  const listed = inventory.find((file) => file.path === CHECK_FILE);
  if (listed === undefined) return null;
  if (content === undefined || sha256Hex(Buffer.from(content)) !== listed.sha256) {
    return 'the check.json on the server is missing or is not the approved one; the operator needs to restore it';
  }
  const check = readCheckFile(String(content), guardedPaths(inventory));
  return typeof check === 'string' ? operator(`cannot run its check.json: ${check}`) : check;
}

/**
 * Whether this runner can run a check safely. Exported so a server can refuse at startup what the
 * runner would refuse at the first run; it looks at nothing but its arguments, so it cannot see
 * the files on disk, the Docker daemon or the image. `checkFile` is the content of the trusted
 * folder's `check.json`, needed when the inventory lists one.
 *
 * This is a refusal gate, not an approval: the approver approves the profile's digest.
 *
 * @returns null, or what to change and who can.
 */
export function checkProfileViolation(
  profile: unknown, imageRef: string, inventory: readonly { path: string; sha256: string }[],
  checkFile?: Buffer | string,
): string | null {
  const shape = shapeViolation(profile, imageRef, inventory);
  if (shape !== null) return shape;
  const check = readTrustedCheck(inventory, checkFile);
  return typeof check === 'string' ? check : null;
}

/** Everything of the gate that needs no file's content. */
function shapeViolation(
  profile: unknown, imageRef: string, inventory: readonly { path: string; sha256: string }[],
): string | null {
  const check = (profile ?? {}) as Record<string, unknown>;
  if (!Array.isArray(inventory) || inventory.length === 0) {
    return 'the check has no list of trusted files; the operator needs to add one to the server settings';
  }
  const paths = new Set<string>();
  for (const file of inventory) {
    if (!isSafeInventoryPath(file?.path) || !SHA256_HEX.test(String(file.sha256)) || paths.has(file.path)) {
      // Not the entry itself: a bad one can be a path of the server.
      return `the check's list of trusted files has a bad or repeated entry (number ${paths.size + 1}); `
        + 'the operator needs to rebuild the list';
    }
    // A disk that folds case would find these where the runner, which matches them exactly, does not.
    const spelled = file.path.toUpperCase().toLowerCase();
    if ((spelled === 'check.json' && file.path !== CHECK_FILE)
        || (spelled.startsWith('protected/') && !file.path.startsWith('protected/'))) {
      return 'the trusted files spell check.json or protected/ with other letters; the operator needs to rename them';
    }
    paths.add(file.path);
  }

  const commands = check.commands as Record<string, unknown>[] | undefined;
  if (!Array.isArray(commands) || commands.length !== 1) return operator('must have exactly one command');
  const command = (commands[0] ?? {}) as Record<string, unknown>;
  if (typeof command.checkId !== 'string' || !NAME.test(command.checkId)) return operator('needs a valid checkId');
  if (command.executable !== '/usr/local/bin/node') return operator('must run /usr/local/bin/node');
  const argv = command.argv as unknown[] | undefined;
  if (!Array.isArray(argv) || argv.length !== 3 || argv[1] !== '--candidate' || argv[2] !== '/candidate'
      || typeof argv[0] !== 'string' || !HARNESS.test(argv[0])) {
    return operator('arguments must be a .mjs harness under /checks, then --candidate /candidate');
  }
  const harness = argv[0].slice('/checks/'.length);
  if (!paths.has(harness)) return operator(`harness ${argv[0]} is not one of the trusted files`);
  // The runner lays the project out by the check.json at the top; a harness reads the one beside itself.
  const beside = `${posix.dirname(harness)}/check.json`;
  if (posix.dirname(harness) !== '.' && (paths.has(CHECK_FILE)
      || [...paths].some((path) => path.toUpperCase().toLowerCase() === beside.toUpperCase().toLowerCase()))) {
    return operator('has a check.json and a harness that is not at the top of the trusted folder; '
      + 'the harness, check.json and protected/ belong at the top');
  }
  if (!paths.has(CHECK_FILE) && [...paths].some((path) => path.startsWith('protected/'))) {
    return operator('has a protected/ folder and no check.json at the top of the trusted folder, so those files '
      + 'would not be used');
  }
  if (command.cwd !== '.') return operator('cwd must be "."');
  const acceptance = command.acceptanceIds as unknown[] | undefined;
  if (!Array.isArray(acceptance) || acceptance.length === 0
      || acceptance.some((id) => typeof id !== 'string' || !NAME.test(id))
      || new Set(acceptance).size !== acceptance.length) {
    return operator('needs at least one valid acceptance id and no id twice');
  }

  const limits = (check.limits ?? {}) as Record<string, unknown>;
  if (!Object.hasOwn(DEMO_NODE_IMAGES, String(limits.platform))) {
    return operator(`platform must be ${Object.keys(DEMO_NODE_IMAGES).join(' or ')}`);
  }
  for (const [key, expected] of Object.entries(ISOLATION)) {
    if (limits[key] !== expected) return operator(`must set ${key} to ${expected}`);
  }
  for (const [key, [min, max]] of Object.entries(CHECK_LIMIT_RANGES)) {
    const value = limits[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      return operator(`limit ${key} must be a whole number from ${min} to ${max}`);
    }
  }

  const image = String(check.runnerImageDigest);
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) return operator('must pin its image by sha256 digest');
  // A leading dash would reach `docker create` as an option.
  if (!/^[^-@\s][^@\s]*@sha256:[a-f0-9]{64}$/.test(imageRef) || !imageRef.endsWith(`@${image}`)) {
    return `the server's check image (imageRef) is not the image the check pins (${image}); `
      + 'the operator needs to make the two agree';
  }
  if (demoFixtureDigest(inventory) !== check.fixtureDigest) {
    return operator('fixtureDigest does not match the trusted files');
  }
  return null;
}

/** The demo-local aggregate fixture digest, bound to the profile. */
export function demoFixtureDigest(files: readonly { path: string; sha256: string }[]): string {
  const ordered = [...files].toSorted((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return sha256Hex(Buffer.from(canonicalJson({
    version: 'demo-trusted-inventory-1',
    files: ordered.map((f) => ({ path: f.path, sha256: f.sha256 })),
  }), 'utf8'));
}

/**
 * File names and other people's text with every control and direction character written out, so
 * none of it acts on the page or terminal that shows a reason.
 */
const visible = (text: string): string => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu,
  (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`);

/** The lists of what a run did not take, with their names written out. */
function shownUnchecked(found: Unchecked): Unchecked {
  const shown = (list: PathList): PathList => ({ ...list,
    paths: list.paths.map((entry) => ({ ...entry, path: visible(entry.path) })) });
  return {
    ...(found.leftOut && { leftOut: shown(found.leftOut) }),
    ...(found.replaced && { replaced: shown(found.replaced) }),
  };
}

/** An error as its author worded it, Git's included. FOR THE LOGS ONLY: it can name server folders. */
const ownWords = (error: unknown): string =>
  `${String(error)} ${(error as { detail?: { stderr?: string } })?.detail?.stderr ?? ''}`.trim();

/**
 * A fault of the server (Git, the disk, Docker) and not of the check or the saved work. THROWN, never
 * returned: a returned refusal is stored as the run's result, while a thrown run stays pending and is
 * tried again. The message is for the logs.
 */
const serverFault = (what: string, error: unknown): Error =>
  new Error(`${what}: ${ownWords((error as Error).cause ?? error)}`, { cause: error });

/** A materialization that says nothing against the project: the disk or the private store. */
const SERVER_MATERIALIZATION_CODES = new Set(['materialization_failed', 'destination_unusable', 'object_missing',
  'invalid_object_size', 'object_size_mismatch', 'inventory_mismatch']);

/** The largest project a check accepts. */
const TREE_LIMITS = Object.freeze({ maxFiles: 50_000, maxFileBytes: 25 << 20, maxTotalBytes: 1 << 30 });

/**
 * A saved file's bytes. Never through a link and never from a pipe or a device, which a writer of
 * that folder could put there to read something else or to hold this process forever.
 */
function readBlob(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    // 1 MiB is the overlay's cap on one saved file.
    if (!stat.isFile() || stat.size > 1 << 20) {
      throw new DemoRunnerError('blob_not_a_saved_file', 'a saved file is not a file of at most 1 MiB');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Verify every declared blob's digest AND length before it is ever admitted. */
/** Blobs read and verified between yields. */
const BLOB_BATCH_SIZE = 32;

function* loadBlobsSteps(
  manifest: Record<string, unknown>, blobsDir: string,
): Generator<number, Map<string, Buffer>, undefined> {
  const blobs = new Map<string, Buffer>();
  let read = 0;
  for (const entry of (manifest.files as Record<string, unknown>[] ?? [])) {
    if (entry.operation !== 'upsert') continue;
    // Reading and digesting every blob of a large snapshot in one burst held
    // the loop just as admission did.
    if (read > 0 && read % BLOB_BATCH_SIZE === 0) yield read;
    read += 1;
    const digest = String(entry.sha256);
    if (!SHA256_HEX.test(digest)) {
      throw new DemoRunnerError('blob_digest_malformed', `${String(entry.path)} declares a malformed sha256`);
    }
    let bytes: Buffer;
    try {
      bytes = readBlob(join(blobsDir, digest));
    } catch (error) {
      if (error instanceof DemoRunnerError) throw error;
      // Not there, or a link: saving again is the remedy. Anything else is this server's to mend.
      if (!['ENOENT', 'ELOOP'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
      throw new DemoRunnerError('blob_missing', `blob ${digest} for ${String(entry.path)} is not on the server`);
    }
    if (sha256Hex(bytes) !== digest) {
      throw new DemoRunnerError('blob_digest_mismatch', `blob ${digest} content does not hash to its name`);
    }
    if (bytes.byteLength !== Number(entry.size)) {
      throw new DemoRunnerError('blob_size_mismatch',
        `${String(entry.path)} declares ${String(entry.size)} bytes, blob holds ${bytes.byteLength}`);
    }
    blobs.set(digest, bytes);
  }
  return blobs;
}

/** Read and verify a snapshot's blobs, yielding to the event loop periodically. */
async function loadBlobsInterruptible(
  manifest: Record<string, unknown>, blobsDir: string, signal?: AbortSignal,
): Promise<Map<string, Buffer>> {
  const steps = loadBlobsSteps(manifest, blobsDir);
  let step = steps.next();
  while (step.done !== true) {
    await stageBoundary(signal, 'blob loading');
    step = steps.next();
  }
  return step.value;
}

function dockerCreateArgv(options: {
  imageRef: string; name: string; platform: string; candidateDir: string; trustedRoot: string;
  profile: Record<string, unknown>; writable: readonly string[]; runnable: readonly string[]; label: string | undefined;
}): string[] {
  const limits = options.profile.limits as Record<string, unknown>;
  const command = (options.profile.commands as Record<string, unknown>[])[0] as Record<string, unknown>;
  return [
    'docker', 'create', '--pull', 'never',
    // Nothing the image declares runs beside the harness, and output is not also written to the
    // daemon's log, which a check that floods for minutes would fill.
    '--no-healthcheck', '--log-driver', 'none',
    '--name', options.name,
    ...(options.label === undefined ? [] : ['--label', options.label]),
    '--platform', options.platform,
    '--network', String(limits.network ?? 'none'),
    '--user', String(limits.user ?? '1000:1000'),
    '--workdir', '/checks',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--memory', String(limits.memoryBytes),
    '--memory-swap', String(limits.memoryBytes),
    '--cpus', String(limits.cpus ?? 1),
    '--pids-limit', String(limits.pids ?? 64),
    '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${String(limits.tmpfsBytes)},mode=1777`,
    '--mount', `type=bind,src=${options.candidateDir},dst=/candidate,readonly`,
    // On top of the read-only project: the only places in it a check can write. Docker mounts a tmpfs
    // noexec unless told otherwise, and only a folder check.json names under `runnable` is.
    ...options.writable.flatMap((folder) => ['--tmpfs', `/candidate/${folder}:rw,nosuid,nodev,`
      + `${options.runnable.includes(folder) ? 'exec' : 'noexec'},`
      + `size=${String(limits.tmpfsBytes)},uid=1000,gid=1000,mode=0755`]),
    '--mount', `type=bind,src=${options.trustedRoot},dst=/checks,readonly`,
    '--entrypoint', String(command.executable),
    options.imageRef,
    ...(command.argv as string[]),
  ];
}

/**
 * What a check printed is shown from its first 4 KiB and its last 28 KiB (checks.ts). 8 KiB more is
 * kept at each cut, so that what is cleaned there is seen whole.
 */
const KEEP_START = (4 + 8) << 10;
const KEEP_END = (28 + 8) << 10;

/** The first and the last bytes of a stream, holding little more than those. */
export function outputEnds(): { add(chunk: Buffer): void; printed(): Printed } {
  const start: Buffer[] = [];
  const end: Buffer[] = [];
  let started = 0;
  let held = 0;
  let total = 0;
  return {
    add(chunk) {
      total += chunk.byteLength;
      const first = chunk.subarray(0, KEEP_START - started);
      if (first.byteLength > 0) start.push(Buffer.from(first));
      started += first.byteLength;
      const rest = chunk.subarray(first.byteLength);
      if (rest.byteLength === 0) return;
      end.push(Buffer.from(rest.subarray(-KEEP_END)));
      held += Math.min(rest.byteLength, KEEP_END);
      while (held - (end[0] as Buffer).byteLength >= KEEP_END) held -= (end.shift() as Buffer).byteLength;
    },
    printed() {
      return total <= KEEP_START + KEEP_END
        ? { start: Buffer.concat([...start, ...end]), end: null }
        : { start: Buffer.concat(start), end: Buffer.concat(end).subarray(-KEEP_END) };
    },
  };
}

/**
 * Run one docker command WITHOUT blocking the event loop.
 *
 * spawnSync would hold the loop for the whole container lifetime, so a timer or
 * an AbortController scheduled by the caller could never fire and an embedding
 * HTTP server would stall. Every docker invocation here is asynchronous.
 */
function docker(args: string[], timeoutMs = 20_000, maxBytes = 1 << 20, giveUp?: AbortSignal,
  both?: ReturnType<typeof outputEnds>): Promise<{
  status: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; truncated: boolean;
}> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    giveUp?.addEventListener('abort', () => { child.kill('SIGKILL'); }, { once: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let retainedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL'); // only this CLI process; the container is handled by id
    }, timeoutMs);

    const retain = (target: Buffer[], chunk: Buffer): void => {
      both?.add(chunk);
      const length = Math.min(chunk.byteLength, maxBytes - retainedBytes);
      if (length > 0) target.push(Buffer.from(chunk.subarray(0, length)));
      retainedBytes += length;
      if (length < chunk.byteLength) truncated = true;
    };
    child.stdout.on('data', (chunk: Buffer) => retain(out, chunk));
    child.stderr.on('data', (chunk: Buffer) => retain(err, chunk));

    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated });
    };
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code));
  });
}

/**
 * Whether cancellation has been requested. This is read through a function
 * because the flag is mutated externally, by the caller, at any time: a
 * control-flow narrowing from an earlier check would otherwise convince the
 * compiler that a later read cannot possibly be true. The helper avoids that
 * stale diagnostic while retaining the runtime cancellation checks.
 */
const isAborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

/** The outcome reported when cancellation lands before any container exists. */
const cancelledBeforeStart = (): ContainerOutcome => ({
  started: false, exitCode: null, stdout: '', stderr: '', termination: 'cancelled',
  truncated: false, containerId: null, cleanupFailed: false,
});

/** Whether an image's configuration, as JSON, declares a volume. Unreadable counts as declaring one. */
function declaresVolume(config: string): boolean {
  try {
    return Object.keys((JSON.parse(config) as { Volumes?: object | null } | null)?.Volumes ?? {}).length > 0;
  } catch {
    return true;
  }
}

/**
 * Why this image cannot run a check here, or null: what Docker says about the daemon and the image.
 * `reason` may be shown to a customer; `detail` is Docker's own words, for the logs.
 */
export async function imageViolation(
  platform: string, imageRef: string,
): Promise<{ reason: string; detail: string; temporary: boolean } | null> {
  const daemon = await docker(['info', '--format', '{{.OSType}}/{{.Architecture}}']);
  // The whole of .Config: an image with no volume may not have the key at all.
  const image = await docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}} {{json .Config}}',
    imageRef]);
  const [imagePlatform = '', config = ''] = image.stdout.toString('utf8').trim().split(/ (.*)/s);
  const reason = daemon.status !== 0 || image.status !== 0
    ? 'Docker or the check image is not available on the server; the operator needs to start Docker and load the image'
      // The classic image store gives a locally built image no digest to be found by.
      + (daemon.status === 0 ? " (one built there is found by its ID only with Docker's containerd image store)" : '')
    : demoRuntimeViolation(platform, daemon.stdout.toString('utf8'), imagePlatform)
      // A declared volume is a writable disk inside an otherwise read-only container.
      ?? (declaresVolume(config)
        ? 'the check image declares a volume, which would be writable; the operator needs to build it without VOLUME'
        : null);
  return reason === null
    ? null
    : { reason, detail: `${daemon.stderr.toString('utf8')}${image.stderr.toString('utf8')}`.slice(0, 2000),
      // A daemon that does not answer may answer again; an image that is not loaded waits for the operator.
      temporary: daemon.status !== 0 || image.timedOut };
}

const NO_NODE = 'program_missing';
const NO_NODE_REASON = 'the check could not start: the check image has no Node at /usr/local/bin/node; '
  + 'the operator needs to build the image on a Node image';

/** Containers that would not be removed, tried again before the next run starts. */
const leftBehind = new Set<string>();

/** Whether the container is gone after this; one that is not is remembered. */
async function removeContainer(containerId: string): Promise<boolean> {
  const removed = await docker(['rm', '-f', containerId], 15_000);
  const gone = removed.status === 0 || removed.stderr.toString('utf8').includes('No such container');
  if (gone) leftBehind.delete(containerId); else leftBehind.add(containerId);
  return gone;
}

/**
 * Run one container to completion under a deadline, an output cap and an
 * optional mid-run cancellation.
 *
 * Termination always targets the EXACT freshly created container id: stop with
 * the agreed grace spent once, inspect the actual running state, kill only if
 * still running, and remove only that owned id. Killing the docker CLI alone
 * would leave the container running, which is why the id is what gets signalled.
 */
async function runContainer(plan: ContainerPlan, signal?: AbortSignal): Promise<ContainerOutcome> {
  const refused = await imageViolation(plan.platform, plan.imageRef);
  if (refused?.temporary === true) throw new Error(`${refused.reason}: ${refused.detail}`);
  if (refused !== null) {
    return { ...cancelledBeforeStart(), termination: 'setup_required', stderr: refused.reason,
      stdout: refused.detail };
  }
  // Cancellation is observed from the very first instant, not only once the
  // container exists. An abort can land while the candidate is still being
  // assembled, or while `docker create` is in flight; in both cases a listener
  // registered later would never fire, so a flag is armed up front.
  let aborted = isAborted(signal);
  const markAborted = (): void => { aborted = true; };
  signal?.addEventListener('abort', markAborted, { once: true });

  if (aborted) {
    signal?.removeEventListener('abort', markAborted);
    return cancelledBeforeStart();
  }

  for (const left of leftBehind) await removeContainer(left);

  const created = await docker([...plan.createArgv].slice(1));
  const containerId = created.stdout.toString('utf8').trim();
  if (created.status !== 0 || containerId.length === 0) {
    signal?.removeEventListener('abort', markAborted);
    // A CLI that was cut off may have left the daemon to create it all the same.
    await docker(['rm', '-f', plan.createArgv[plan.createArgv.indexOf('--name') + 1] as string], 15_000);
    const said = created.stderr.toString('utf8').slice(0, 2000);
    if (created.timedOut || /no space left/i.test(said) || (await docker(['info'])).status !== 0) {
      throw new Error(`Docker could not create the container: ${said}`);
    }
    return {
      started: false, exitCode: null, stdout: '', stderr: said,
      termination: 'create_failed', truncated: false, containerId: null, cleanupFailed: false,
    };
  }

  let termination: string | null = null;
  let ending: Promise<void> | null = null;
  const attach = new AbortController();
  /**
   * End the container, whatever state it is in: TERM, one bounded grace, then REMOVAL. Stopping
   * alone does nothing to one that is created and about to start, which would then run its whole
   * time limit; a removed one cannot start.
   */
  const end = (reason: string): Promise<void> => {
    if (ending === null) {
      termination = reason;
      ending = (async () => {
        await docker(['stop', '--time', String(Math.ceil(plan.graceMs / 1000)), containerId], 8000);
        await removeContainer(containerId);
        attach.abort(); // nothing is left to attach to
      })();
    }
    return ending;
  };

  // The abort may have landed while `create` was in flight. The container now
  // exists, so it is removed rather than left behind.
  if (aborted) {
    signal?.removeEventListener('abort', markAborted);
    await end('cancelled');
    const removedEarly = await removeContainer(containerId);
    return {
      started: false, exitCode: null, stdout: '', stderr: '', termination: 'cancelled',
      truncated: false, containerId, cleanupFailed: !removedEarly,
    };
  }

  const onAbort = (): void => { void end('cancelled'); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const both = outputEnds();
  const attached = await docker(['start', '-a', containerId], plan.timeoutMs, plan.maxOutputBytes, attach.signal,
    both);
  signal?.removeEventListener('abort', onAbort);
  signal?.removeEventListener('abort', markAborted);
  if (attached.timedOut) void end('timeout');
  await ending;

  // `State.ExitCode` also reads 0 for a container that never started or is still running (the
  // attach can end early when the daemon drops it), so only an exited one has a verdict.
  const inspected = await docker(['inspect', '-f',
    '{{.State.Status}} {{.State.ExitCode}} {{.State.Running}} {{.State.OOMKilled}}', containerId], 8000);
  const [state, rawExit, rawRunning, rawOutOfMemory] = inspected.stdout.toString('utf8').trim().split(' ');
  // Never started, and Docker names the program: the image holds no Node where it is run from.
  if (termination === null && state === 'created' && attached.stderr.includes('exec: "/usr/local/bin/node"')) {
    termination = NO_NODE;
  }
  // Anything else that did not end by itself, by its limits or by being cancelled is Docker's doing,
  // as is a time limit reached while Docker answers nothing: no result of this work.
  const answering = termination === 'timeout' ? await docker(['info']) : null;
  if ((termination === null && state !== 'exited') || (answering !== null && answering.status !== 0)) {
    // The attach also carries what the project printed, which is never logged: only for a container
    // that never started are its words Docker's.
    const said = answering !== null && answering.status !== 0 ? answering.stderr
      : inspected.status !== 0 ? inspected.stderr : state === 'created' ? attached.stderr : null;
    const gone = await removeContainer(containerId) || await removeContainer(containerId);
    throw Object.assign(new Error(`Docker did not run the check to its end (${inspected.status === 0
      ? `the container is ${state}` : 'Docker is not answering'}): ${said?.toString('utf8').slice(0, 2000) ?? ''}`),
    gone ? {} : { cleanupFailed: true, containerId });
  }
  const exitCode = termination === null && inspected.status === 0
    ? Number.parseInt(rawExit ?? '', 10) : null;

  const removed = await removeContainer(containerId);
  // A container we removed ourselves cannot be inspected any more.
  const cleanupFailed = !removed || (ending === null && rawRunning === undefined);

  const truncated = attached.truncated;
  return {
    started: true,
    exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
    stdout: attached.stdout.subarray(0, plan.maxOutputBytes).toString('utf8'),
    stderr: attached.stderr.subarray(0, plan.maxOutputBytes).toString('utf8'),
    termination,
    truncated,
    containerId,
    cleanupFailed,
    printed: both.printed(),
    outOfMemory: rawOutOfMemory === 'true',
  };
}

/**
 * The identity of one selected participant. NUL joins the parts so no value can
 * spell another tuple by containing the separator.
 */
const tupleKey = (sessionId: unknown, manifestHash: unknown, sequence: unknown): string =>
  `${String(sessionId)}\u0000${String(manifestHash)}\u0000${String(sequence)}`;

const CLASHES_NAMED = 20;

/** Whether `a` is `b` or lies in the folder `b`. */
const under = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`);

/** The files of a conflict and whose saved work touches each, from the assembly's list. */
function clashesOf(conflicts: readonly string[], snapshots: readonly DemoSnapshotInput[]) {
  // On a file against a folder Git moves one aside as `<path>~<commit>`: the saved path is meant.
  const paths = [...new Set(conflicts.map((path) => path.replace(/~(?:[a-f0-9]{40}){1,2}$/, '')))];
  const clashes = paths.slice(0, CLASHES_NAMED).map((path) => ({
    path: visible(path),
    sessions: snapshots.map((s) => s.manifest as { sessionId: string; files: { path: string }[] })
      .filter((m) => m.files.some((f) => under(f.path, path) || under(path, f.path)))
      .map((m) => m.sessionId).toSorted(),
  }));
  return { clashes, moreClashes: paths.length - clashes.length };
}

const LEFT_OUT_REASON = 'its commands passed, but they did not look at every saved file: whoever saved a file '
  + 'named here can withdraw it, or whoever maintains the check can have the check take it';

const UNSENT_REASON = 'its commands passed, but without every saved file: whoever saved one named here that '
  + 'could not be sent can make it sendable or withdraw it, or whoever maintains the check can list it under `ignored`';

/** Why a check that ran did not pass, in words. */
function whyNotPassed(outcome: ContainerOutcome, limits: Record<string, unknown>): string {
  if (outcome.termination === NO_NODE) return NO_NODE_REASON;
  if (outcome.termination === 'timeout') {
    return `it ran out of time (the check may take ${Number(limits.timeoutMs) / 1000} s)`;
  }
  if (outcome.outOfMemory === true) {
    return `it ran out of memory (the check may use ${Math.round(Number(limits.memoryBytes) / 2 ** 20)} MiB)`;
  }
  return outcome.termination === null && outcome.exitCode !== null
    ? `the check ended with exit code ${outcome.exitCode}`
    : 'it was stopped before it finished';
}

/**
 * Execute one demo candidate end to end.
 *
 * Every verification happens BEFORE execution: manifests, blob digests and
 * lengths, the pinned baseline B, the trusted inventory and the profile's
 * fixture digest. A refusal never reaches a container.
 */
/**
 * Run one demo candidate.
 *
 * Cancellation contract, unchanged for callers (A1 owns per-attempt
 * cancellation): pass an `AbortSignal` in `options.signal`. Aborting it at ANY
 * point returns a resolved `DemoRunResult` with `status: 'cancelled'` and no
 * passing check -- it never rejects, and never becomes a pass or a failure.
 * Cancellation before or during preparation creates NO container; cancellation
 * during execution stops and removes the owned container. Preparation now hands
 * the event loop back throughout, so an abort raised by a timer or an incoming
 * request is observed while preparation is still running.
 */
export async function runDemoCandidate(options: DemoRunOptions): Promise<DemoRunResult> {
  try {
    return await runDemoCandidateInner(options);
  } catch (error) {
    // A cancelled preparation is a cancelled attempt, not a thrown failure and
    // never a check result.
    if (error instanceof PreparationCancelledError) {
      return {
        candidateDigest: demoCandidateDigest(options.job), attemptId: options.attemptId,
        status: 'cancelled', checks: [], logs: '',
      };
    }
    throw error;
  }
}

async function runDemoCandidateInner(options: DemoRunOptions): Promise<DemoRunResult> {
  const {
    job, attemptId, snapshots, baselineRepository, privateRoot, trustedRoot, profile, imageRef, signal,
  } = options;

  // Attempt identity is supplied and preserved verbatim; it is never minted here.
  const candidateDigest = demoCandidateDigest(job);
  // THE REASON REACHES THE CUSTOMER and never holds a path of this server, so it takes no words from
  // Git, Node or Docker. Those go to `detail`, which is kept in the logs for the operator.
  const refuse = (status: DemoStatus, setupReason: string, detail = ''): DemoRunResult =>
    ({ candidateDigest, attemptId, status, checks: [], logs: publicLogs(detail, '', 1 << 16),
      setupReason: visible(setupReason) });

  for (const [label, value] of [['work folder (privateRoot)', privateRoot], ['trusted files folder (trustedRoot)', trustedRoot],
    ['starting repository (baselineRepository)', baselineRepository]] as const) {
    if (typeof value !== 'string' || !isAbsolute(value)) {
      return refuse('setup_required', `the server's ${label} must be an absolute path; the operator needs to change it`);
    }
  }
  if (isAborted(signal)) return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '' };
  if (typeof job.baseCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.baseCommit)) {
    return refuse('setup_required',
      "the room's starting commit is not a full Git commit id; the operator needs to set it again");
  }

  // The profile must be the one the job pins, for the image the job pins.
  if (String(profile.runnerImageDigest) !== String(job.runnerImageDigest)) {
    return refuse('setup_required', "the server's check names another image than the room's approved check; "
      + 'the operator needs to configure the approved one, or the approver needs to approve the new one');
  }

  // The SUPPLIED profile must be the one the job pins. Recomputing a digest over
  // whatever profile arrived only proves the pair is self-consistent, so the
  // job's own pinned digest is what the recomputation must equal.
  let supplied: string;
  try {
    supplied = demoCheckProfileDigest(profile);
  } catch {
    return refuse('setup_required', operator('holds a value that is not a whole number or text where one belongs'));
  }
  if (supplied !== String(job.checkProfileDigest)) {
    return refuse('setup_required', "the server's check is not the one approved for this room; "
      + 'the operator needs to configure the approved one, or the approver needs to approve the new one');
  }

  // The trusted inventory is an EXPLICIT caller input, from the coordinator's
  // recorded preparation. It is never guessed from a sidecar file next to the
  // trusted root: provenance must be supplied, not inferred from a path.
  const trustedFiles = (options.trustedInventory
    ?? (profile.trustedInventory as { path: string; sha256: string }[] | undefined)
    ?? []) as { path: string; sha256: string }[];
  // And it must still be a shape that can be run safely, however consistent the pair is.
  const violation = shapeViolation(profile, imageRef, trustedFiles);
  if (violation !== null) return refuse('setup_required', violation);

  const verification = await verifyTrustedInventoryInterruptible(trustedRoot, trustedFiles, { signal });
  if (!verification.verified) {
    return refuse('setup_required',
      'the trusted check files on the server are not the approved ones: '
      + `${verification.observations.slice(0, 5).map((o) => `${o.path} (${o.problem})`).join(', ')}; `
      + 'the operator needs to restore them',
      `${trustedRoot}: ${verification.observations.map((o) => `${o.path}: ${o.detail}`).join('\n')}`);
  }
  let unlisted: string[];
  try {
    unlisted = unlistedEntries(trustedRoot, trustedFiles);
  } catch (error) {
    return refuse('setup_required', 'the trusted check folder on the server cannot be read in full; '
      + 'the operator needs to look at it', `${trustedRoot}: ${ownWords(error)}`);
  }
  if (unlisted.length > 0) {
    return refuse('setup_required', 'the trusted check folder on the server holds what is not on the approved list: '
      + `${unlisted.join(', ')}; the operator needs to remove it, or add it to the list and have the check approved again`,
      `${trustedRoot}: ${unlisted.join(', ')}`);
  }
  // Read only now: the files are known to be the listed ones, ordinary files all.
  const check = readTrustedCheck(trustedFiles, trustedFiles.some((file) => file.path === CHECK_FILE)
    ? readFileSync(join(trustedRoot, CHECK_FILE)) : undefined);
  if (typeof check === 'string') return refuse('setup_required', check);

  // ---- private assembly, from the job's pinned baseline -----------------
  // Every stage boundary hands the event loop back, so a timer or an abort
  // delivered by the embedding server is observed DURING preparation rather
  // than only once the container stage is reached.
  await stageBoundary(signal, 'assembly');
  mkdirSync(privateRoot, { recursive: true });
  const store = createPrivateStore(join(privateRoot, 'private.git'));
  try {
    await importBaselineInterruptible(store, baselineRepository, job.baseCommit, job.baseCommit,
      { projectId: String(job.projectId), epochId: String(job.epochId) }, signal);
  } catch (error) {
    if (isAborted(signal)) return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '' };
    if (!(error instanceof AdmissionError)) {
      throw serverFault(`the starting commit could not be read from the starting repository ${baselineRepository}`, error);
    }
    return refuse('setup_required', "the room's starting commit could not be read from the server's starting "
      + 'repository; the operator needs to check that it holds that commit',
      `${baselineRepository}: ${ownWords(error)}`);
  }

  // EXACT BIJECTION between the job's selected participant tuples and the
  // submitted snapshots. Checking only that each submitted hash appears
  // somewhere admits an omitted participant, a duplicate, or a snapshot whose
  // session or sequence contradicts the selection. Invalid input is refused; it
  // is never repaired by inventing or dropping a participant.
  const jobParticipants = (job.participants as Record<string, unknown>[] ?? []);
  if (jobParticipants.length === 0) return refuse('setup_required', 'no participant is selected; someone needs to join and save');
  const outstanding = new Map<string, number>();
  for (const p of jobParticipants) {
    const key = tupleKey(p.sessionId, p.manifestHash, p.sequence);
    if (outstanding.has(key)) {
      return refuse('setup_required', `${String(p.sessionId)} is selected more than once; the operator needs to look at the room`);
    }
    outstanding.set(key, 1);
  }

  const commits = [];
  for (const [index, snapshot] of snapshots.entries()) {
    const manifest = snapshot.manifest as Record<string, unknown>;

    // The manifest must agree with the job about the source position it claims.
    for (const [field, jobValue] of [
      ['projectId', job.projectId], ['epochId', job.epochId],
      ['baseCommit', job.baseCommit], ['specRevision', job.specRevision],
    ] as const) {
      if (String(manifest[field]) !== String(jobValue)) {
        return refuse('setup_required',
          `a saved change has ${field} ${String(manifest[field])} and the room is at ${String(jobValue)}; `
          + 'its participant needs to save again');
      }
    }

    const key = tupleKey(manifest.sessionId, manifest.manifestHash, manifest.sequence);
    if (!outstanding.has(key)) {
      return refuse('setup_required',
        `the saved change ${String(manifest.sequence)} of session ${String(manifest.sessionId)} is not one selected `
        + 'for this check; its participant needs to save again');
    }
    outstanding.delete(key); // consumed: a second identical submission is extra

    let blobs: Map<string, Buffer>;
    try {
      blobs = await loadBlobsInterruptible(manifest, snapshot.blobsDir, signal);
    } catch (error) {
      if (error instanceof PreparationCancelledError) throw error;
      // Node's system errors have an `errno`: the disk or the process, not the saved work.
      if (typeof (error as NodeJS.ErrnoException).errno === 'number') {
        throw serverFault(`the saved files in ${snapshot.blobsDir} could not be read`, error);
      }
      const why = error instanceof DemoRunnerError ? error.message : 'the list of saved files cannot be read';
      return refuse('setup_required', `the saved files of session ${String(manifest.sessionId)} are incomplete `
        + `(${why}); its participant needs to save again`, `${snapshot.blobsDir}: ${ownWords(error)}`);
    }
    try {
      // Yields INSIDE the participant, so a large snapshot no longer admits
      // every file before cancellation can be observed.
      commits.push(await writeSnapshotCommitInterruptible(
        store, manifest, blobs, join(privateRoot, `admit-${index}.index`),
        () => stageBoundary(signal, 'admission'),
      ));
    } catch (error) {
      if (error instanceof PreparationCancelledError) throw error;
      // Only the admission rules' own words: a Node or Git error names folders of this server. Node's
      // TypeErrors carry a `code`, the rules' do not.
      const rule = error instanceof AdmissionError || (error instanceof TypeError && !('code' in error));
      if (error instanceof AdmissionError && error.code === 'unstorable_start') {
        return refuse('setup_required', `${error.message}; whoever maintains the project needs to rename it and set `
          + 'the room to that starting commit');
      }
      if (!rule) throw serverFault(`the saved change of session ${String(manifest.sessionId)} could not be stored`, error);
      return refuse('setup_required', `the saved change of session ${String(manifest.sessionId)} was not accepted `
        + `(${(error as Error).message}); its participant needs to fix it and save again`, ownWords(error));
    }
    await stageBoundary(signal, 'admission');
  }
  if (outstanding.size > 0) {
    const missing = [...outstanding.keys()].map((k) => k.split('\u0000')[0]).join(', ');
    return refuse('setup_required', `nothing was received from ${missing}; the participant needs to save again`);
  }
  if (commits.length === 0) return refuse('setup_required', 'nothing was saved yet; a participant needs to save');

  await stageBoundary(signal, 'assembly');
  const assembled = assemble(store, commits);
  await stageBoundary(signal, 'assembly');
  if (assembled.status !== 'assembled') {
    // A conflict has NO runnable tree, so nothing is materialized or executed.
    return {
      candidateDigest, attemptId, status: 'conflict', checks: [],
      reason: 'the saved work clashes, so it cannot be combined',
      ...clashesOf(assembled.conflicts as string[], snapshots),
      logs: publicLogs(visible(assembled.messages.map((m) => String((m as { message?: unknown }).message)).join('\n')),
        '', Number((profile.limits as Record<string, unknown>).maxOutputBytes)),
    };
  }

  let materialized;
  let notChecked: Unchecked = {};
  // What the saves went without: the check saw an older version of it, or none.
  let unnamed = 0;
  const unsent = snapshots.flatMap(({ manifest }) => {
    const { sessionId, unsupported = [], unsupportedMore = 0 } = manifest as {
      sessionId: string; unsupported?: { path: string; reason: string }[]; unsupportedMore?: number;
    };
    unnamed += unsupportedMore;
    return unsupported.map(({ path, reason }) => ({ path, sessionId, why: reason }));
  });
  try {
    // The project as the check sees it: with a check.json, laid out with the protected files.
    let tree = assembled.tree;
    if (check !== null) {
      ({ tree, notChecked } = await layOut({
        store, tree, check, indexFile: join(privateRoot, `layout-${attemptId}.index`), signal,
        guarded: guardedPaths(trustedFiles).map((path) => ({ path, source: join(trustedRoot, 'protected', path) })),
        saved: snapshots.flatMap(({ manifest }) => {
          const { sessionId, files } = manifest as { sessionId: string; files: { path: string }[] };
          return files.map(({ path }) => ({ path, sessionId }));
        }),
        unsent, unnamed,
      }));
    } else {
      // Every file is taken as saved, so only what was not sent is unchecked.
      notChecked = unchecked(() => 'taken', unsent, unnamed);
    }
    notChecked = shownUnchecked(notChecked);
    materialized = await materializeTreeInterruptible({
      store, tree, destinationParent: privateRoot, destinationName: `candidate-${attemptId}`,
      limits: TREE_LIMITS,
      baseline: job.baseCommit,
      signal,
    });
    if (check !== null) await makeFolders(materialized.destination, materialized.files, check.folders, signal);
  } catch (error) {
    // Cancellation is NOT a materialization refusal and must never be reported
    // as a check outcome. It ends the attempt with no container created.
    if (error instanceof PreparationCancelledError) {
      return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '', assembledTree: assembled.tree };
    }
    // What failed while writing is wrapped; the fault that says whose it is lies inside.
    const fault = error instanceof MaterializationError && error.cause instanceof MaterializationError
      ? error.cause : error;
    const partial = error instanceof MaterializationError ? error.partialDirectory : null;
    const where = partial ?? join(privateRoot, `candidate-${attemptId}`);
    if (!(fault instanceof LayoutError
        || (fault instanceof MaterializationError && !SERVER_MATERIALIZATION_CODES.has(fault.code)))) {
      throw serverFault(`the project could not be written to ${where}`, error);
    }
    return refuse('setup_required', (error as Error).message, `${where}: ${ownWords((error as Error).cause ?? error)}`);
  }

  if (isAborted(signal)) {
    return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '', assembledTree: assembled.tree };
  }

  // ---- real container execution -----------------------------------------
  const limits = profile.limits as Record<string, unknown>;
  const command = (profile.commands as Record<string, unknown>[])[0] as Record<string, unknown>;
  const plan: ContainerPlan = {
    platform: String(limits.platform), imageRef,
    createArgv: dockerCreateArgv({
      imageRef, name: `cc-demo-${attemptId}-${Date.now().toString(36)}`,
      platform: String(limits.platform ?? 'linux/arm64'),
      candidateDir: materialized.destination, trustedRoot, profile, writable: check?.folders ?? [],
      runnable: check?.runnable ?? [],
      label: options.containerLabel,
    }),
    timeoutMs: Number(limits.timeoutMs ?? 10_000),
    maxOutputBytes: Number(limits.maxOutputBytes ?? 65_536),
    graceMs: 400,
  };
  const outcome = await (options.containerRunner ?? runContainer)(plan, signal);

  const logs = publicLogs(outcome.stdout, outcome.stderr, plan.maxOutputBytes, outcome.truncated, outcome.cleanupFailed);
  const cleanup = outcome.cleanupFailed
    ? { cleanupFailed: true, ...(outcome.containerId === null ? {} : { containerId: outcome.containerId }) } : {};
  const notPassed = (termination = outcome.termination) => ({
    ...cleanup,
    reason: whyNotPassed({ ...outcome, termination }, limits),
    ...(options.keepPrinted === true && outcome.printed !== undefined ? { printed: outcome.printed } : {}),
  });

  if (!outcome.started) {
    if (outcome.termination === 'cancelled') {
      return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs, assembledTree: assembled.tree,
        ...cleanup };
    }
    // Docker's own words can hold server paths; they are in the logs. The expiry command finds these
    // reasons by their first words.
    const why = outcome.termination === 'setup_required' ? outcome.stderr
      : "Docker refused it; the operator needs to check the check's limits and image against this server";
    return { candidateDigest, attemptId, status: 'setup_required', checks: [], logs,
      assembledTree: assembled.tree, setupReason: `container could not be created: ${why}`, ...cleanup };
  }
  if (isAborted(signal) || outcome.termination === 'cancelled') {
    return { candidateDigest, attemptId, status: 'cancelled', assembledTree: assembled.tree, logs,
      ...notPassed(outcome.termination ?? 'cancelled'),
      checks: [{ checkId: String(command.checkId), result: 'cancelled', exitCode: outcome.exitCode,
        termination: outcome.termination ?? 'cancelled' }] };
  }
  if (outcome.termination !== null) {
    return { candidateDigest, attemptId, ...notChecked, status: 'incomplete', assembledTree: assembled.tree, logs,
      ...notPassed(),
      ...(outcome.termination === NO_NODE ? { setupReason: NO_NODE_REASON } : {}),
      checks: [{ checkId: String(command.checkId), result: 'incomplete', exitCode: outcome.exitCode,
        termination: outcome.termination }] };
  }

  // Trusted process facts only: the harness's own exit code decides, never a
  // candidate-written file or a line of candidate stdout.
  const passed = outcome.exitCode === 0;
  return {
    candidateDigest, attemptId, ...notChecked,
    // The commands passed, but not over everything that was saved.
    status: !passed ? 'failed' : notChecked.leftOut === undefined ? 'passed' : 'incomplete',
    checks: [{ checkId: String(command.checkId), result: passed ? 'passed' : 'failed', exitCode: outcome.exitCode }],
    logs,
    ...(passed ? cleanup : notPassed()),
    ...(passed && notChecked.leftOut !== undefined && {
      reason: notChecked.leftOut.paths.some((entry) => entry.why !== undefined) ? UNSENT_REASON : LEFT_OUT_REASON,
    }),
    assembledTree: assembled.tree,
  };
}
