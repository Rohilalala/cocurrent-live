/**
 * Trusted demo runner: submitted manifests -> private assembly -> exact
 * materialization -> trusted verification -> REAL container execution.
 *
 * This is the hackathon demo path. It is explicitly demo-local: the profile it
 * consumes is a closed demo profile, and the public pnpm-only profile schema is
 * unchanged and does not validate this command.
 *
 * What it returns are PROCESS FACTS from a trusted harness executed inside a
 * container. A candidate package script, a candidate-written result file or a
 * terminal line is never accepted as a substitute. Current-versus-historical
 * projection and criterion coverage belong to C1 and Priyanshu, not here.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createPrivateStore, importBaseline, assemble, writeSnapshotCommit } from '../proof/assembly.mjs';
import { materializeTree, MaterializationError } from './materialize-tree.ts';
import { verifyTrustedInventory } from './trusted-inventory.ts';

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
  readonly containerRunner?: (plan: ContainerPlan) => ContainerOutcome;
}

export interface ContainerPlan {
  readonly createArgv: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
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
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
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
    .sort((a, b) => String(a.sessionId) < String(b.sessionId) ? -1 : String(a.sessionId) > String(b.sessionId) ? 1 : 0)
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

/** The demo-local aggregate fixture digest, bound to the profile. */
export function demoFixtureDigest(files: readonly { path: string; sha256: string }[]): string {
  const ordered = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return sha256Hex(Buffer.from(canonicalJson({
    version: 'demo-trusted-inventory-1',
    files: ordered.map((f) => ({ path: f.path, sha256: f.sha256 })),
  }), 'utf8'));
}

/** Verify every declared blob's digest AND length before it is ever admitted. */
function loadBlobs(manifest: Record<string, unknown>, blobsDir: string): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  for (const entry of (manifest.files as Record<string, unknown>[] ?? [])) {
    if (entry.operation !== 'upsert') continue;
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
    '--memory', `${Math.floor(Number(limits.memoryBytes) / (1024 * 1024))}m`,
    '--cpus', String(limits.cpus ?? 1),
    '--pids-limit', String(limits.pids ?? 64),
    '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${Math.floor(Number(limits.tmpfsBytes) / (1024 * 1024))}m,mode=1777`,
    '--mount', `type=bind,src=${options.candidateDir},dst=/candidate,readonly`,
    '--mount', `type=bind,src=${options.trustedRoot},dst=/checks,readonly`,
    '--entrypoint', String(command.executable),
    options.imageRef,
    ...(command.argv as string[]),
  ];
}

const docker = (args: string[], timeoutMs = 20_000, maxBytes = 1 << 20) =>
  spawnSync('docker', args, { encoding: 'buffer', timeout: timeoutMs, maxBuffer: maxBytes });

/**
 * Run one container to completion under a deadline and an output cap.
 *
 * Termination targets the EXACT freshly created container id: TERM, a bounded
 * grace, then kill if still running. Killing the Docker CLI alone would leave
 * the container running, so the container id is always the thing signalled, and
 * only that owned id is ever removed. A cleanup failure stays visible.
 */
function runContainer(plan: ContainerPlan): ContainerOutcome {
  const created = docker([...plan.createArgv].slice(1));
  const containerId = created.stdout.toString('utf8').trim();
  if (created.status !== 0 || containerId.length === 0) {
    return {
      started: false, exitCode: null, stdout: '', stderr: created.stderr.toString('utf8').slice(0, 2000),
      termination: 'create_failed', truncated: false, containerId: null, cleanupFailed: false,
    };
  }

  const started = docker(['start', '-a', containerId], plan.timeoutMs, plan.maxOutputBytes + 1);
  const timedOut = started.error !== undefined && (started.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  let termination: string | null = null;

  if (timedOut || started.signal !== null) {
    termination = timedOut ? 'timeout' : `signal:${String(started.signal)}`;
    // Signal the CONTAINER, not the CLI: TERM, bounded grace, then kill.
    docker(['stop', '--time', '1', containerId], 8000);
    const state = docker(['inspect', '-f', '{{.State.Running}}', containerId], 8000)
      .stdout.toString('utf8').trim();
    if (state === 'true') docker(['kill', containerId], 8000);
  }

  const inspected = docker(['inspect', '-f', '{{.State.ExitCode}} {{.State.Running}}', containerId], 8000);
  const [rawExit, rawRunning] = inspected.stdout.toString('utf8').trim().split(' ');
  const exitCode = termination === null && inspected.status === 0 ? Number.parseInt(rawExit ?? '', 10) : null;

  const removed = docker(['rm', '-f', containerId], 15_000);
  const cleanupFailed = removed.status !== 0 || rawRunning === undefined;

  const rawOut = started.stdout ?? Buffer.alloc(0);
  const rawErr = started.stderr ?? Buffer.alloc(0);
  const truncated = rawOut.byteLength + rawErr.byteLength > plan.maxOutputBytes;
  return {
    started: true,
    exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
    stdout: rawOut.subarray(0, plan.maxOutputBytes).toString('utf8'),
    stderr: rawErr.subarray(0, plan.maxOutputBytes).toString('utf8'),
    termination,
    truncated,
    containerId,
    cleanupFailed,
  };
}

/**
 * Execute one demo candidate end to end.
 *
 * Every verification happens BEFORE execution: manifests, blob digests and
 * lengths, the pinned baseline B, the trusted inventory and the profile's
 * fixture digest. A refusal never reaches a container.
 */
export async function runDemoCandidate(options: DemoRunOptions): Promise<DemoRunResult> {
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
  if (signal?.aborted === true) return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '' };

  // The profile must be the one the job pins, and its fixture digest must match
  // the trusted inventory actually presented.
  if (String(profile.runnerImageDigest) !== String(job.runnerImageDigest)) {
    return refuse('setup_required', 'profile runnerImageDigest does not match the job');
  }
  if (!imageRef.includes(String(job.runnerImageDigest))) {
    return refuse('setup_required', `imageRef ${imageRef} does not carry the job's pinned image digest`);
  }

  // The trusted inventory is an EXPLICIT caller input, from the coordinator's
  // recorded preparation. It is never guessed from a sidecar file next to the
  // trusted root: provenance must be supplied, not inferred from a path.
  const trustedFiles = (options.trustedInventory
    ?? (profile.trustedInventory as { path: string; sha256: string }[] | undefined)
    ?? []) as { path: string; sha256: string }[];
  if (trustedFiles.length === 0) {
    return refuse('setup_required', 'no trusted inventory supplied; provenance must be an explicit input');
  }

  const verification = verifyTrustedInventory(trustedRoot, trustedFiles);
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
  mkdirSync(privateRoot, { recursive: true });
  const store = createPrivateStore(join(privateRoot, 'private.git'));
  try {
    importBaseline(store, baselineRepository, 'refs/heads/main', String(job.baseCommit),
      { projectId: String(job.projectId), epochId: String(job.epochId) });
  } catch (error) {
    return refuse('setup_required', `baseline import refused: ${(error as Error).message}`);
  }

  const selected = new Map((job.participants as Record<string, unknown>[] ?? [])
    .map((p) => [String(p.manifestHash), p]));
  const commits = [];
  for (const [index, snapshot] of snapshots.entries()) {
    const manifest = snapshot.manifest as Record<string, unknown>;
    if (!selected.has(String(manifest.manifestHash))) {
      return refuse('setup_required',
        `submitted manifest ${String(manifest.manifestHash)} is not one the job selected`);
    }
    let blobs: Map<string, Buffer>;
    try {
      blobs = loadBlobs(manifest, snapshot.blobsDir);
    } catch (error) {
      return refuse('setup_required', (error as Error).message);
    }
    try {
      commits.push(writeSnapshotCommit(store, manifest, blobs, join(privateRoot, `admit-${index}.index`)));
    } catch (error) {
      return refuse('setup_required', `snapshot admission refused: ${(error as Error).message}`);
    }
  }
  if (commits.length === 0) return refuse('setup_required', 'no snapshots supplied');

  const assembled = assemble(store, commits);
  if (assembled.status !== 'assembled') {
    // A conflict has NO runnable tree, so nothing is materialized or executed.
    return {
      candidateDigest, attemptId, status: 'conflict', checks: [],
      logs: assembled.messages.map((m: { message: string }) => m.message).join('\n'),
    };
  }

  let materialized;
  try {
    materialized = materializeTree({
      store, tree: assembled.tree, destinationParent: privateRoot, destinationName: `candidate-${attemptId}`,
      limits: { maxFiles: 2000, maxFileBytes: 4 << 20, maxTotalBytes: 64 << 20 },
    });
  } catch (error) {
    const detail = error instanceof MaterializationError ? `${error.code}: ${error.message}` : String(error);
    return refuse('setup_required', `materialization refused: ${detail}`);
  }

  if (signal?.aborted === true) {
    return { candidateDigest, attemptId, status: 'cancelled', checks: [], logs: '', assembledTree: assembled.tree };
  }

  // ---- real container execution -----------------------------------------
  const limits = profile.limits as Record<string, unknown>;
  const command = (profile.commands as Record<string, unknown>[])[0] as Record<string, unknown>;
  const plan: ContainerPlan = {
    createArgv: dockerCreateArgv({
      imageRef, name: `cc-demo-${attemptId}-${Date.now().toString(36)}`,
      platform: String(limits.platform ?? 'linux/arm64'),
      candidateDir: materialized.destination, trustedRoot, profile,
    }),
    timeoutMs: Number(limits.timeoutMs ?? 10_000),
    maxOutputBytes: Number(limits.maxOutputBytes ?? 65_536),
  };
  const outcome = (options.containerRunner ?? runContainer)(plan);

  const logs = [outcome.stdout, outcome.stderr].filter((s) => s.length > 0).join('\n')
    + (outcome.truncated ? '\n[output truncated at the configured cap]' : '')
    + (outcome.cleanupFailed ? '\n[container cleanup did not complete; see the owned container id]' : '');

  if (!outcome.started) {
    return { candidateDigest, attemptId, status: 'setup_required', checks: [], logs,
      assembledTree: assembled.tree, setupReason: `container could not be created: ${outcome.stderr.slice(0, 300)}` };
  }
  if (signal?.aborted === true || outcome.termination === 'cancelled') {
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
