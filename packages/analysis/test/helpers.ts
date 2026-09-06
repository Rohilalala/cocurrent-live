/**
 * Shared test input builders.
 *
 * The approved graph is read from specs/examples/requirements.json, the reviewed
 * account-email example, so the tests exercise the real approved mapping instead of a
 * private copy that could drift. Reading it happens here in the test layer only; the
 * library itself never touches the filesystem.
 *
 * Candidate and profile identity are built with the SHARED helpers, not recomputed here.
 * `TEST_PROFILE_DIGEST` is `checkProfileDigest(TEST_PROFILE)` and every candidate digest
 * is `candidateDigest(job)`, so a test cannot accidentally assert that analysis agrees
 * with a second local encoder: it has to agree with the approved one.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  candidateDigest,
  candidateSnapshotHashes,
  checkProfileDigest,
  type CheckOutcome,
  type CheckProfile,
  type ExecutionEvidence,
  type RunnerJob,
  matchFailureClearances,
} from '@cocurrent/contracts';
import type { ApprovedGraph, CandidateInputs, DeclaredScope, SnapshotSummary } from '../src/types.js';
import { parseApprovedGraph } from '../src/input.js';

export const APPROVED_GRAPH_PATH = new URL('../../../specs/examples/requirements.json', import.meta.url);
export const EPOCH = 'epoch-1';
export const REVISION = 3;

export function readRequirementsDocument(): unknown {
  return JSON.parse(readFileSync(APPROVED_GRAPH_PATH, 'utf8')) as unknown;
}

export function approvedGraph(specRevision: number = REVISION): ApprovedGraph {
  return parseApprovedGraph(readRequirementsDocument(), specRevision);
}

export function digest(label: string): string {
  return createHash('sha256').update(label, 'utf8').digest('hex');
}

export const RUNNER_IMAGE = 'sha256:' + digest('runner-image');

/**
 * The approved check profile for these tests, mapping the example graph's real
 * `check.email` to its real `ac.email` acceptance criterion.
 */
export const TEST_PROFILE: CheckProfile = {
  schemaVersion: '0.2.0',
  profileId: 'profile.account.pilot',
  runnerImageDigest: RUNNER_IMAGE,
  fixtureDigest: digest('account-fixture'),
  commands: [
    {
      checkId: 'check.email',
      executable: 'pnpm',
      argv: ['test:integration'],
      cwd: '.',
      acceptanceIds: ['ac.email'],
    },
  ],
  limits: { timeoutSeconds: 120, memoryMiB: 2048, cpus: 2, pids: 256, maxLogBytes: 2097152, network: 'none' },
};

/** A second approved check, used where a candidate must prove two things at once. */
export const TWO_CHECK_PROFILE: CheckProfile = {
  ...TEST_PROFILE,
  profileId: 'profile.account.two',
  commands: [
    ...TEST_PROFILE.commands,
    {
      checkId: 'check.ui',
      executable: 'pnpm',
      argv: ['test:ui'],
      cwd: '.',
      acceptanceIds: ['ac.ui'],
    },
  ],
};

export const TEST_PROFILE_DIGEST = checkProfileDigest(TEST_PROFILE);

export function scope(
  sessionId: string,
  taskIds: string[],
  plannedPaths: string[],
  overrides: Partial<DeclaredScope> = {},
): DeclaredScope {
  return {
    sessionId,
    taskIds,
    requirementIds: ['req.email'],
    contractIds: [],
    plannedPaths,
    expectedSpecRevision: REVISION,
    expectedIntentRevision: 1,
    ...overrides,
  };
}

export function snapshot(sessionId: string, paths: string[], overrides: Partial<SnapshotSummary> = {}): SnapshotSummary {
  return {
    sessionId,
    epochId: EPOCH,
    sequence: 1,
    specRevision: REVISION,
    intentRevision: 1,
    manifestHash: digest(sessionId + ':' + paths.join('|')),
    files: paths.map((path) => ({ path, operation: 'upsert' as const })),
    ...overrides,
  };
}

/**
 * The server-resolved job that selected exactly these snapshots.
 *
 * Participants carry the session-to-snapshot ASSOCIATION, which is what the identity
 * comparison now preserves. Ordering is left to the shared `orderParticipants`, reached
 * through `candidateSnapshotHashes`, so a test never encodes the ordering rule itself.
 */
export function jobFor(snapshots: readonly SnapshotSummary[], overrides: Partial<RunnerJob> = {}): RunnerJob {
  return {
    projectId: 'example-account',
    epochId: EPOCH,
    baseCommit: 'c525557a59b91c36652052776110afe033afdf37',
    specRevision: REVISION,
    participants: snapshots.map((item) => ({
      sessionId: item.sessionId,
      manifestHash: item.manifestHash,
      sequence: item.sequence,
    })),
    checkProfileDigest: TEST_PROFILE_DIGEST,
    runnerImageDigest: RUNNER_IMAGE,
    imageIdentityKind: 'registry-manifest',
    policyVersion: '0.2.0',
    ...overrides,
  };
}

export function inputs(
  scopes: DeclaredScope[],
  snapshots: SnapshotSummary[],
  evidence: ExecutionEvidence[] = [],
  overrides: Partial<CandidateInputs> = {},
): CandidateInputs {
  return {
    projectId: 'example-account',
    epochId: EPOCH,
    job: jobFor(snapshots),
    approvedProfile: TEST_PROFILE,
    scopes,
    snapshots,
    evidence,
    ...overrides,
  };
}

/**
 * Evidence describing exactly the supplied job.
 *
 * `attemptId` defaults to a value distinct from the candidate digest, because collapsing
 * the two is itself a refusal (`ATTEMPT_IDENTITY_COLLAPSED`) and a default that tripped it
 * would make every other assertion in a test noisy.
 */
export function evidenceFor(
  job: RunnerJob,
  checks: readonly CheckOutcome[],
  overrides: Partial<ExecutionEvidence> = {},
): ExecutionEvidence {
  return {
    candidateDigest: candidateDigest(job),
    attemptId: 'attempt.1',
    epochId: job.epochId,
    specRevision: job.specRevision,
    snapshotHashes: candidateSnapshotHashes(job),
    checkProfileDigest: job.checkProfileDigest,
    executedImageDigest: job.runnerImageDigest,
    status: checks.some((check) => check.result === 'failed') ? 'failed' : 'passed',
    excludedSessions: [],
    checks,
    ...overrides,
  };
}

/** A passing outcome for one approved check. */
export function passed(checkId: string, acceptanceIds: readonly string[] = ['ac.email']): CheckOutcome {
  return { checkId, acceptanceIds, exitCode: 0, result: 'passed', evidenceRef: 'log/' + checkId };
}

/** A failing outcome with a real non-zero exit. */
export function failed(checkId: string, acceptanceIds: readonly string[] = ['ac.email']): CheckOutcome {
  return { checkId, acceptanceIds, exitCode: 1, result: 'failed', evidenceRef: 'log/' + checkId };
}

/** Deterministic, seed-free reordering used to prove the classifier ignores input order. */
export function reversed<T>(values: readonly T[]): T[] {
  return [...values].toReversed();
}

/**
 * Produce APPROVED per-failure clearance records with the shared matcher.
 *
 * Tests never hand-build a `ClearanceRecord`: doing so would prove only that
 * reconciliation agrees with a fixture, not that it agrees with the shared decision. The
 * one exception is the forgery controls, which deliberately construct a record the shared
 * matcher would never have produced and assert that reconciliation refuses it anyway.
 */
export function approvedClearances(options: {
  job: RunnerJob;
  profile: CheckProfile;
  evidence: ExecutionEvidence;
  failures: readonly {
    findingId: string;
    version: number;
    persistedVersion?: number;
    failedCheckIds: readonly string[];
    uncoveredAcceptanceIds: readonly string[];
    previousAttemptId?: string;
    includedSessionIds?: readonly string[];
    excludedSessionIds?: readonly string[];
    boundSelection?: boolean;
  }[];
  ordinal?: number;
  currentOrdinal?: number;
  position?: { specRevision: number; sequences: Record<string, number> };
  currentPosition?: { specRevision: number; sequences: Record<string, number> };
}): ReturnType<typeof matchFailureClearances> {
  const at = options.position ?? sourcePositionOf(options.job);
  return matchFailureClearances({
    evidence: options.evidence,
    job: options.job,
    profile: options.profile,
    ordering: {
      attemptId: options.evidence.attemptId,
      ordinal: options.ordinal ?? 2,
      currentOrdinal: options.currentOrdinal ?? 2,
    },
    evidencePosition: at,
    currentPosition: options.currentPosition ?? at,
    cases: options.failures.map((failure) => {
      const previousAttemptId = failure.previousAttemptId ?? 'attempt.0';
      const previousDigest = candidateDigest(options.job);
      return {
        identity: { findingId: failure.findingId, version: failure.version },
        persistedVersion: failure.persistedVersion ?? failure.version,
        failure: {
          candidateDigest: previousDigest,
          attemptId: previousAttemptId,
          failedCheckIds: failure.failedCheckIds,
          uncoveredAcceptanceIds: failure.uncoveredAcceptanceIds,
          excludedSessions: failure.excludedSessionIds ?? [],
        },
        selection:
          failure.boundSelection === false
            ? null
            : {
                candidateDigest: previousDigest,
                attemptId: previousAttemptId,
                includedSessionIds:
                  failure.includedSessionIds ?? options.job.participants.map((p) => p.sessionId),
                excludedSessionIds: failure.excludedSessionIds ?? [],
              },
      };
    }),
  });
}

/** The source position a job describes: approved revision plus per-session sequence. */
export function sourcePositionOf(job: RunnerJob): { specRevision: number; sequences: Record<string, number> } {
  const sequences: Record<string, number> = {};
  for (const participant of job.participants) sequences[participant.sessionId] = participant.sequence;
  return { specRevision: job.specRevision, sequences };
}
