/**
 * Trusted demo runner: submitted manifests -> private assembly -> exact
 * materialization -> trusted verification -> REAL container execution.
 *
 * This is the hackathon demo path. It is explicitly demo-local: the profile it
 * consumes is a closed demo profile. Since M4 the public profile schema carries
 * this shape as its closed trusted-harness variant, so a lead can approve it;
 * the gate below still enforces the fixed command, image and isolation itself.
 *
 * What it returns are PROCESS FACTS from a trusted harness executed inside a
 * container. A candidate package script, a candidate-written result file or a
 * terminal line is never accepted as a substitute. Current-versus-historical
 * projection and criterion coverage belong to C1 and Priyanshu, not here.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createPrivateStore, importBaseline, assemble, writeSnapshotCommitInterruptible, comparePathsByCodePoint } from '../proof/assembly.mjs';
import { materializeTreeInterruptible, MaterializationError } from './materialize-tree.ts';
import { verifyTrustedInventoryInterruptible } from './trusted-inventory.ts';
import { PreparationCancelledError, stageBoundary } from './cooperative.ts';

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
  if (!Object.hasOwn(DEMO_NODE_IMAGES, platform)) return 'unsupported runner platform';
  if (normalizedDaemon !== platform) return `Docker daemon platform ${normalizedDaemon} does not match ${platform}`;
  if (image.trim() !== platform) return `Docker image platform ${image.trim()} does not match ${platform}`;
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
 * The CLOSED demo profile's fixed shape.
 *
 * Recomputing the digest of an attacker-supplied profile only proves the pair is
 * self-consistent, so the demo's fixed command, image, platform and isolation
 * bounds are additionally required. C1's immutable bootstrap remains the
 * approval authority; this is a refusal gate, not an approval.
 */
const DEMO_PROFILE_REQUIREMENTS = Object.freeze({
  commandCount: 1,
  checkId: 'check.email',
  executable: '/usr/local/bin/node',
  argv: ['/checks/trusted-check/harness/run-check.mjs', '--candidate', '/candidate'],
  cwd: '.',
  acceptanceIds: ['ac.email'],
  limits: Object.freeze({
    network: 'none', user: '1000:1000',
    readOnlyRootfs: 'true', capDrop: 'ALL', noNewPrivileges: 'true',
    candidateMount: 'read-only', trustedMount: 'read-only',
  }),
});

/** @returns a refusal reason, or null when the closed demo shape holds. */
function demoProfileViolation(profile: Record<string, unknown>): string | null {
  const commands = profile.commands as Record<string, unknown>[] | undefined;
  if (!Array.isArray(commands) || commands.length !== DEMO_PROFILE_REQUIREMENTS.commandCount) {
    return `demo profile must declare exactly ${DEMO_PROFILE_REQUIREMENTS.commandCount} command`;
  }
  const command = commands[0] as Record<string, unknown>;
  if (command.checkId !== DEMO_PROFILE_REQUIREMENTS.checkId) {
    return `demo profile checkId must be ${DEMO_PROFILE_REQUIREMENTS.checkId}`;
  }
  if (command.executable !== DEMO_PROFILE_REQUIREMENTS.executable) {
    return `demo profile executable must be ${DEMO_PROFILE_REQUIREMENTS.executable}, saw ${String(command.executable)}`;
  }
  const argv = command.argv as string[] | undefined;
  if (!Array.isArray(argv) || argv.length !== DEMO_PROFILE_REQUIREMENTS.argv.length
      || argv.some((a, i) => a !== DEMO_PROFILE_REQUIREMENTS.argv[i])) {
    return `demo profile argv must be the fixed trusted harness invocation, saw ${JSON.stringify(argv)}`;
  }
  if (command.cwd !== DEMO_PROFILE_REQUIREMENTS.cwd) return 'demo profile cwd must be "."';
  const acceptance = command.acceptanceIds as string[] | undefined;
  if (!Array.isArray(acceptance) || acceptance.length !== 1
      || acceptance[0] !== DEMO_PROFILE_REQUIREMENTS.acceptanceIds[0]) {
    return `demo profile must map ${DEMO_PROFILE_REQUIREMENTS.checkId} to ac.email`;
  }
  const limits = (profile.limits ?? {}) as Record<string, unknown>;
  const expectedImage = DEMO_NODE_IMAGES[String(limits.platform)];
  if (!expectedImage || profile.runnerImageDigest !== expectedImage) {
    return 'demo profile must pin a supported platform and its exact Node image digest';
  }
  for (const [key, expected] of Object.entries(DEMO_PROFILE_REQUIREMENTS.limits)) {
    if (String(limits[key]) !== expected) {
      return `demo profile ${key} must be ${expected}, saw ${String(limits[key])}`;
    }
  }
  for (const [key, max] of [['timeoutMs', 10_000], ['maxOutputBytes', 65_536],
    ['memoryBytes', 268_435_456], ['cpus', 1], ['pids', 64], ['tmpfsBytes', 16_777_216]] as const) {
    const value = Number(limits[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      return `demo profile ${key} must be a positive integer no greater than ${max}, saw ${String(limits[key])}`;
    }
  }
  if (Number(limits.memoryBytes) < 6 * 1024 * 1024 || Number(limits.tmpfsBytes) < 4096) {
    return 'demo profile requires at least 6 MiB memory and 4096 bytes scratch';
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
      bytes = readFileSync(join(blobsDir, digest));
    } catch {
      throw new DemoRunnerError('blob_missing', `blob ${digest} for ${String(entry.path)} is not in ${blobsDir}`);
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
  profile: Record<string, unknown>;
}): string[] {
  const limits = options.profile.limits as Record<string, unknown>;
  const command = (options.profile.commands as Record<string, unknown>[])[0] as Record<string, unknown>;
  return [
    'docker', 'create', '--pull', 'never',
    '--name', options.name,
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
    '--mount', `type=bind,src=${options.trustedRoot},dst=/checks,readonly`,
    '--entrypoint', String(command.executable),
    options.imageRef,
    ...(command.argv as string[]),
  ];
}

/**
 * Run one docker command WITHOUT blocking the event loop.
 *
 * spawnSync would hold the loop for the whole container lifetime, so a timer or
 * an AbortController scheduled by the caller could never fire and an embedding
 * HTTP server would stall. Every docker invocation here is asynchronous.
 */
function docker(args: string[], timeoutMs = 20_000, maxBytes = 1 << 20): Promise<{
  status: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; truncated: boolean;
}> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
  const daemon = await docker(['info', '--format', '{{.OSType}}/{{.Architecture}}']);
  const image = await docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', plan.imageRef]);
  const runtimeViolation = daemon.status !== 0 || image.status !== 0
    ? 'Docker daemon or pinned image metadata unavailable'
    : demoRuntimeViolation(plan.platform, daemon.stdout.toString('utf8'), image.stdout.toString('utf8'));
  if (runtimeViolation) return { ...cancelledBeforeStart(), termination: 'setup_required', stderr: runtimeViolation };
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

  const created = await docker([...plan.createArgv].slice(1));
  const containerId = created.stdout.toString('utf8').trim();
  if (created.status !== 0 || containerId.length === 0) {
    signal?.removeEventListener('abort', markAborted);
    return {
      started: false, exitCode: null, stdout: '', stderr: created.stderr.toString('utf8').slice(0, 2000),
      termination: 'create_failed', truncated: false, containerId: null, cleanupFailed: false,
    };
  }

  let termination: string | null = null;
  /** Stop the CONTAINER: TERM, one bounded grace, then kill only if still up. */
  const stopContainer = async (reason: string): Promise<void> => {
    if (termination !== null) return;
    termination = reason;
    await docker(['stop', '--time', String(Math.ceil(plan.graceMs / 1000)), containerId], 8000);
    const running = (await docker(['inspect', '-f', '{{.State.Running}}', containerId], 8000))
      .stdout.toString('utf8').trim();
    if (running === 'true') await docker(['kill', containerId], 8000);
  };

  // The abort may have landed while `create` was in flight. The container now
  // exists, so it is stopped and removed rather than left behind.
  if (aborted) {
    signal?.removeEventListener('abort', markAborted);
    await stopContainer('cancelled');
    const removedEarly = await docker(['rm', '-f', containerId], 15_000);
    return {
      started: false, exitCode: null, stdout: '', stderr: '', termination: 'cancelled',
      truncated: false, containerId, cleanupFailed: removedEarly.status !== 0,
    };
  }

  const onAbort = (): void => { void stopContainer('cancelled'); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const attached = await docker(['start', '-a', containerId], plan.timeoutMs, plan.maxOutputBytes);
  signal?.removeEventListener('abort', onAbort);
  signal?.removeEventListener('abort', markAborted);
  if (attached.timedOut) await stopContainer('timeout');

  // `State.ExitCode` also reads 0 for a container that never started or is still running (the
  // attach can end early when the daemon drops it), so only an exited one has a verdict.
  const inspected = await docker(
    ['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}} {{.State.Running}}', containerId], 8000);
  const [state, rawExit, rawRunning] = inspected.stdout.toString('utf8').trim().split(' ');
  if (termination === null && state !== 'exited') termination = 'did_not_finish';
  const exitCode = termination === null && inspected.status === 0
    ? Number.parseInt(rawExit ?? '', 10) : null;

  const removed = await docker(['rm', '-f', containerId], 15_000);
  const cleanupFailed = removed.status !== 0 || rawRunning === undefined;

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
  };
}

/**
 * The identity of one selected participant. NUL joins the parts so no value can
 * spell another tuple by containing the separator.
 */
const tupleKey = (sessionId: unknown, manifestHash: unknown, sequence: unknown): string =>
  `${String(sessionId)}\u0000${String(manifestHash)}\u0000${String(sequence)}`;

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
  const refuse = (status: DemoStatus, setupReason: string): DemoRunResult =>
    ({ candidateDigest, attemptId, status, checks: [], logs: '', setupReason });

  for (const [label, value] of [['privateRoot', privateRoot], ['trustedRoot', trustedRoot],
    ['baselineRepository', baselineRepository]] as const) {
    if (typeof value !== 'string' || !isAbsolute(value)) {
      return refuse('setup_required', `${label} must be an absolute path`);
    }
  }
  if (isAborted(signal)) return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '' };
  if (typeof job.baseCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.baseCommit)) {
    return refuse('setup_required', 'job baseCommit must be a full lowercase Git object id');
  }

  // The profile must be the one the job pins, and its fixture digest must match
  // the trusted inventory actually presented.
  if (String(profile.runnerImageDigest) !== String(job.runnerImageDigest)) {
    return refuse('setup_required', 'profile runnerImageDigest does not match the job');
  }
  if (imageRef.split('@').length !== 2 || imageRef.split('@')[1] !== String(job.runnerImageDigest)) {
    return refuse('setup_required', `imageRef ${imageRef} does not carry the job's pinned image digest`);
  }

  // The SUPPLIED profile must be the one the job pins. Recomputing a digest over
  // whatever profile arrived only proves the pair is self-consistent, so the
  // job's own pinned digest is what the recomputation must equal.
  const suppliedDigest = demoCheckProfileDigest(profile);
  if (!SHA256_HEX.test(String(job.checkProfileDigest))) {
    return refuse('setup_required', 'job checkProfileDigest is not a lowercase hex sha256');
  }
  if (suppliedDigest !== String(job.checkProfileDigest)) {
    return refuse('setup_required',
      `checkProfileDigest mismatch: job pins ${String(job.checkProfileDigest)}, supplied profile hashes to ${suppliedDigest}`);
  }
  // And it must still be the CLOSED demo profile: a substituted command,
  // weakened isolation or a different image is refused even when the pair is
  // internally consistent. C1's immutable bootstrap remains the approval.
  const profileViolation = demoProfileViolation(profile);
  if (profileViolation !== null) return refuse('setup_required', profileViolation);

  // The trusted inventory is an EXPLICIT caller input, from the coordinator's
  // recorded preparation. It is never guessed from a sidecar file next to the
  // trusted root: provenance must be supplied, not inferred from a path.
  const trustedFiles = (options.trustedInventory
    ?? (profile.trustedInventory as { path: string; sha256: string }[] | undefined)
    ?? []) as { path: string; sha256: string }[];
  if (trustedFiles.length === 0) {
    return refuse('setup_required', 'no trusted inventory supplied; provenance must be an explicit input');
  }

  const verification = await verifyTrustedInventoryInterruptible(trustedRoot, trustedFiles, { signal });
  if (!verification.verified) {
    return refuse('setup_required',
      `trusted inventory did not verify: ${verification.observations.map((o) => `${o.path} (${o.problem})`).join(', ')}`);
  }
  const computedFixture = demoFixtureDigest(trustedFiles);
  if (computedFixture !== String(profile.fixtureDigest)) {
    return refuse('setup_required',
      `fixtureDigest mismatch: profile pins ${String(profile.fixtureDigest)}, trusted tree yields ${computedFixture}`);
  }

  // ---- private assembly, from the job's pinned baseline -----------------
  // Every stage boundary hands the event loop back, so a timer or an abort
  // delivered by the embedding server is observed DURING preparation rather
  // than only once the container stage is reached.
  await stageBoundary(signal, 'assembly');
  mkdirSync(privateRoot, { recursive: true });
  const store = createPrivateStore(join(privateRoot, 'private.git'));
  try {
    importBaseline(store, baselineRepository, job.baseCommit, job.baseCommit,
      { projectId: String(job.projectId), epochId: String(job.epochId) });
  } catch (error) {
    return refuse('setup_required', `baseline import refused: ${(error as Error).message}`);
  }

  // EXACT BIJECTION between the job's selected participant tuples and the
  // submitted snapshots. Checking only that each submitted hash appears
  // somewhere admits an omitted participant, a duplicate, or a snapshot whose
  // session or sequence contradicts the selection. Invalid input is refused; it
  // is never repaired by inventing or dropping a participant.
  const jobParticipants = (job.participants as Record<string, unknown>[] ?? []);
  if (jobParticipants.length === 0) return refuse('setup_required', 'the job selects no participants');
  const outstanding = new Map<string, number>();
  for (const p of jobParticipants) {
    const key = tupleKey(p.sessionId, p.manifestHash, p.sequence);
    if (outstanding.has(key)) {
      return refuse('setup_required', `the job selects ${String(p.sessionId)} more than once`);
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
          `submitted manifest ${field} ${String(manifest[field])} contradicts the job's ${String(jobValue)}`);
      }
    }

    const key = tupleKey(manifest.sessionId, manifest.manifestHash, manifest.sequence);
    if (!outstanding.has(key)) {
      return refuse('setup_required',
        `submitted snapshot (session ${String(manifest.sessionId)}, manifest ${String(manifest.manifestHash)}, `
        + `sequence ${String(manifest.sequence)}) is not one the job selected`);
    }
    outstanding.delete(key); // consumed: a second identical submission is extra

    let blobs: Map<string, Buffer>;
    try {
      blobs = await loadBlobsInterruptible(manifest, snapshot.blobsDir, signal);
    } catch (error) {
      if (error instanceof PreparationCancelledError) throw error;
      return refuse('setup_required', (error as Error).message);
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
      return refuse('setup_required', `snapshot admission refused: ${(error as Error).message}`);
    }
    await stageBoundary(signal, 'admission');
  }
  if (outstanding.size > 0) {
    const missing = [...outstanding.keys()].map((k) => k.split('\u0000')[0]).join(', ');
    return refuse('setup_required', `the job selects participants with no submitted snapshot: ${missing}`);
  }
  if (commits.length === 0) return refuse('setup_required', 'no snapshots supplied');

  await stageBoundary(signal, 'assembly');
  const assembled = assemble(store, commits);
  await stageBoundary(signal, 'assembly');
  if (assembled.status !== 'assembled') {
    // A conflict has NO runnable tree, so nothing is materialized or executed.
    return {
      candidateDigest, attemptId, status: 'conflict', checks: [],
      logs: publicLogs(assembled.messages.map((m) => String((m as { message?: unknown }).message)).join('\n'),
        '', Number((profile.limits as Record<string, unknown>).maxOutputBytes)),
    };
  }

  let materialized;
  try {
    materialized = await materializeTreeInterruptible({
      store, tree: assembled.tree, destinationParent: privateRoot, destinationName: `candidate-${attemptId}`,
      limits: { maxFiles: 2000, maxFileBytes: 4 << 20, maxTotalBytes: 64 << 20 },
      signal,
    });
  } catch (error) {
    // Cancellation is NOT a materialization refusal and must never be reported
    // as a check outcome. It ends the attempt with no container created.
    if (error instanceof PreparationCancelledError) {
      return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '', assembledTree: assembled.tree };
    }
    const detail = error instanceof MaterializationError ? `${error.code}: ${error.message}` : String(error);
    return refuse('setup_required', `materialization refused: ${detail}`);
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
      candidateDir: materialized.destination, trustedRoot, profile,
    }),
    timeoutMs: Number(limits.timeoutMs ?? 10_000),
    maxOutputBytes: Number(limits.maxOutputBytes ?? 65_536),
    graceMs: 400,
  };
  const outcome = await (options.containerRunner ?? runContainer)(plan, signal);

  const logs = publicLogs(outcome.stdout, outcome.stderr, plan.maxOutputBytes, outcome.truncated, outcome.cleanupFailed);

  if (!outcome.started) {
    if (outcome.termination === 'cancelled') {
      return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs, assembledTree: assembled.tree };
    }
    return { candidateDigest, attemptId, status: 'setup_required', checks: [], logs,
      assembledTree: assembled.tree, setupReason: `container could not be created: ${outcome.stderr.slice(0, 300)}` };
  }
  if (isAborted(signal) || outcome.termination === 'cancelled') {
    return { candidateDigest, attemptId, status: 'cancelled', assembledTree: assembled.tree, logs,
      checks: [{ checkId: String(command.checkId), result: 'cancelled', exitCode: outcome.exitCode,
        termination: outcome.termination ?? 'cancelled' }] };
  }
  if (outcome.termination !== null) {
    return { candidateDigest, attemptId, status: 'incomplete', assembledTree: assembled.tree, logs,
      checks: [{ checkId: String(command.checkId), result: 'incomplete', exitCode: outcome.exitCode,
        termination: outcome.termination }] };
  }

  // Trusted process facts only: the harness's own exit code decides, never a
  // candidate-written file or a line of candidate stdout.
  const passed = outcome.exitCode === 0;
  return {
    candidateDigest, attemptId,
    status: passed ? 'passed' : 'failed',
    checks: [{ checkId: String(command.checkId), result: passed ? 'passed' : 'failed', exitCode: outcome.exitCode }],
    logs,
    assembledTree: assembled.tree,
  };
}
