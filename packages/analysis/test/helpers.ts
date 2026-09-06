/**
 * Shared test input builders.
 *
 * The approved graph is read from specs/examples/requirements.json, the reviewed
 * account-email example, so the tests exercise the real approved mapping instead of a
 * private copy that could drift. Reading it happens here in the test layer only; the
 * library itself never touches the filesystem.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type {
  ApprovedGraph,
  CandidateInputs,
  CheckExecutionEvidence,
  DeclaredScope,
  SnapshotSummary,
} from '../src/types.ts';
import { parseApprovedGraph } from '../src/input.ts';

export const APPROVED_GRAPH_PATH = new URL('../../../specs/examples/requirements.json', import.meta.url);
export const EPOCH = 'epoch-1';
export const REVISION = 3;
export const PROFILE_DIGEST = digest('account-integration-profile');

export function readRequirementsDocument(): unknown {
  return JSON.parse(readFileSync(APPROVED_GRAPH_PATH, 'utf8')) as unknown;
}

export function approvedGraph(specRevision: number = REVISION): ApprovedGraph {
  return parseApprovedGraph(readRequirementsDocument(), specRevision);
}

export function digest(label: string): string {
  return createHash('sha256').update(label, 'utf8').digest('hex');
}

export function scope(sessionId: string, taskIds: string[], plannedPaths: string[], overrides: Partial<DeclaredScope> = {}): DeclaredScope {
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

export const RUNNER_IMAGE = 'sha256:' + digest('runner-image').slice(0, 64);

export function inputs(
  scopes: DeclaredScope[],
  snapshots: SnapshotSummary[],
  evidence: CheckExecutionEvidence[] = [],
  overrides: Partial<CandidateInputs> = {},
): CandidateInputs {
  return {
    projectId: 'example-account',
    epochId: EPOCH,
    activeCheckProfileDigest: PROFILE_DIGEST,
    scopes,
    snapshots,
    evidence,
    ...overrides,
  };
}

export function evidenceFor(
  candidateId: string,
  snapshots: SnapshotSummary[],
  checks: CheckExecutionEvidence['checks'],
  overrides: Partial<CheckExecutionEvidence> = {},
): CheckExecutionEvidence {
  return {
    candidateId,
    epochId: EPOCH,
    specRevision: REVISION,
    snapshotHashes: [...snapshots]
      .sort((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0))
      .map((item) => item.manifestHash),
    checkProfileDigest: PROFILE_DIGEST,
    runnerImageDigest: RUNNER_IMAGE,
    status: checks.some((check) => check.result === 'failed') ? 'failed' : 'passed',
    excludedSessions: [],
    checks,
    ...overrides,
  };
}

/** Deterministic, seed-free reordering used to prove the classifier ignores input order. */
export function reversed<T>(values: T[]): T[] {
  return [...values].reverse();
}
