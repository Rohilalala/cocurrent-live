/**
 * Boundary parsing for untrusted analysis input.
 *
 * Analysis is a pure library, so it never trusts the caller's object shapes. Every field
 * is checked and a structured AnalysisInputError names the exact path inside the payload.
 * No `any`, no silent coercion and no default that could hide a missing mapping.
 */
import type {
  ApprovedGraph,
  CandidateInputs,
  CandidateStatus,
  CheckOutcome,
  CheckProfile,
  DeclaredScope,
  EdgeType,
  ExecutionEvidence,
  GraphEdge,
  GraphNode,
  NodeKind,
  RunnerJob,
  SnapshotSummary,
} from './types.js';
import { IMAGE_DIGEST_PATTERN, approvedProfileProblems, runnerJobProblems } from '@cocurrent/contracts';
import { parseFilePath, parsePathPattern } from './paths.js';

export class AnalysisInputError extends Error {
  readonly code: string;
  readonly path: string;
  constructor(code: string, path: string, message: string) {
    super(message + ' (at ' + path + ')');
    this.name = 'AnalysisInputError';
    this.code = code;
    this.path = path;
  }
}

const ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;

const NODE_KINDS: NodeKind[] = [
  'requirement',
  'component',
  'contract',
  'constraint',
  'decision',
  'task',
  'acceptance',
  'check',
];

const EDGE_TYPES: EdgeType[] = [
  'implements',
  'affects',
  'depends_on',
  'provides',
  'consumes',
  'governed_by',
  'accepted_by',
  'verified_by',
];

const CANDIDATE_STATUSES: CandidateStatus[] = [
  'queued',
  'assembling',
  'conflict',
  'checking',
  'passed',
  'failed',
  'cancelled',
  'superseded',
  'incomplete',
  'setup_required',
];

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected an object.');
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new AnalysisInputError('INVALID_INPUT', path, 'Expected an array.');
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected a non-empty string.');
  }
  return value;
}

function identifier(value: unknown, path: string): string {
  const raw = text(value, path);
  if (!ID_PATTERN.test(raw)) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected a bounded ASCII identifier.');
  }
  return raw;
}

function integer(value: unknown, path: string, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected an integer not smaller than ' + String(minimum) + '.');
  }
  return value;
}

function hex64(value: unknown, path: string): string {
  const raw = text(value, path);
  if (!HEX64_PATTERN.test(raw)) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected a lowercase 64 character sha-256 hex digest.');
  }
  return raw;
}

function member<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const raw = text(value, path);
  const found = allowed.find((candidate) => candidate === raw);
  if (found === undefined) {
    throw new AnalysisInputError('INVALID_INPUT', path, 'Expected one of: ' + allowed.join(', ') + '.');
  }
  return found;
}

function identifiers(value: unknown, path: string): string[] {
  return list(value, path).map((item, index) => identifier(item, path + '/' + String(index)));
}

/** Declared path patterns: exact relative paths or trailing subtree patterns. */
function patternList(value: unknown, path: string): string[] {
  return list(value, path).map((item, index) => {
    const raw = text(item, path + '/' + String(index));
    const parsed = parsePathPattern(raw);
    if (!parsed.ok) throw new AnalysisInputError(parsed.code, path + '/' + String(index), parsed.message);
    return raw;
  });
}

export function parseGraphNode(value: unknown, path: string): GraphNode {
  const node = record(value, path);
  const details = record(node.details, path + '/details');
  return {
    id: identifier(node.id, path + '/id'),
    kind: member(node.kind, path + '/kind', NODE_KINDS),
    title: text(node.title, path + '/title'),
    paths: patternList(node.paths, path + '/paths'),
    tags: list(node.tags, path + '/tags').map((tag, index) => text(tag, path + '/tags/' + String(index))),
    details: {
      contractText: typeof details.contractText === 'string' ? details.contractText : '',
      checkProfileId: typeof details.checkProfileId === 'string' ? details.checkProfileId : '',
      acceptanceText: typeof details.acceptanceText === 'string' ? details.acceptanceText : '',
    },
  };
}

export function parseGraphEdge(value: unknown, path: string): GraphEdge {
  const edge = record(value, path);
  return {
    from: identifier(edge.from, path + '/from'),
    type: member(edge.type, path + '/type', EDGE_TYPES),
    to: identifier(edge.to, path + '/to'),
  };
}

/**
 * Read an approved graph from a requirements document shape.
 *
 * `specRevision` is supplied by the caller because a requirements document carries the
 * proposal `baseRevision`, not the approved revision assigned when the lead approves it.
 */
export function parseApprovedGraph(value: unknown, specRevision: number): ApprovedGraph {
  const document = record(value, '');
  const nodes = list(document.nodes, '/nodes').map((node, index) => parseGraphNode(node, '/nodes/' + String(index)));
  const known = new Set<string>();
  for (const node of nodes) {
    if (known.has(node.id)) {
      throw new AnalysisInputError('DUPLICATE_ID', '/nodes', 'Duplicate node id ' + node.id + '.');
    }
    known.add(node.id);
  }
  const edges = list(document.edges, '/edges').map((edge, index) => parseGraphEdge(edge, '/edges/' + String(index)));
  for (const [index, edge] of edges.entries()) {
    if (!known.has(edge.from) || !known.has(edge.to)) {
      throw new AnalysisInputError('DANGLING_EDGE', '/edges/' + String(index), 'Edge endpoint is not an approved node.');
    }
  }
  return {
    projectId: identifier(document.projectId, '/projectId'),
    specRevision: integer(specRevision, '/specRevision', 0),
    nodes,
    edges,
  };
}

export function parseDeclaredScope(value: unknown, path: string): DeclaredScope {
  const scope = record(value, path);
  return {
    sessionId: identifier(scope.sessionId, path + '/sessionId'),
    taskIds: identifiers(scope.taskIds, path + '/taskIds'),
    requirementIds: identifiers(scope.requirementIds, path + '/requirementIds'),
    contractIds: identifiers(scope.contractIds, path + '/contractIds'),
    plannedPaths: patternList(scope.plannedPaths, path + '/plannedPaths'),
    expectedSpecRevision: integer(scope.expectedSpecRevision, path + '/expectedSpecRevision', 0),
    expectedIntentRevision: integer(scope.expectedIntentRevision, path + '/expectedIntentRevision', 0),
  };
}

export function parseSnapshotSummary(value: unknown, path: string): SnapshotSummary {
  const snapshot = record(value, path);
  const files = list(snapshot.files, path + '/files').map((file, index) => {
    const at = path + '/files/' + String(index);
    const entry = record(file, at);
    const raw = text(entry.path, at + '/path');
    const parsed = parseFilePath(raw);
    if (!parsed.ok) throw new AnalysisInputError(parsed.code, at + '/path', parsed.message);
    return {
      path: raw,
      operation: member(entry.operation, at + '/operation', ['upsert', 'delete']),
    };
  });
  return {
    sessionId: identifier(snapshot.sessionId, path + '/sessionId'),
    epochId: identifier(snapshot.epochId, path + '/epochId'),
    sequence: integer(snapshot.sequence, path + '/sequence', 1),
    specRevision: integer(snapshot.specRevision, path + '/specRevision', 0),
    intentRevision: integer(snapshot.intentRevision, path + '/intentRevision', 0),
    manifestHash: hex64(snapshot.manifestHash, path + '/manifestHash'),
    files,
  };
}

/**
 * One executed check row.
 *
 * Field shape is established here; the SEMANTIC rules (a pass needs an actual exit 0, a
 * failed row with a null exit needs a bounded termination record, a not_run row has
 * neither) belong to the shared `checkOutcomeProblems` and are applied by
 * `evidenceProblems`. Duplicating them here would create a second opinion about what a
 * legal outcome is.
 */
function parseCheckOutcome(value: unknown, path: string): CheckOutcome {
  const outcome = record(value, path);
  const exitCode = outcome.exitCode;
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) {
    throw new AnalysisInputError('INVALID_INPUT', path + '/exitCode', 'Expected an integer exit code or null.');
  }
  const base = {
    checkId: identifier(outcome.checkId, path + '/checkId'),
    acceptanceIds: identifiers(outcome.acceptanceIds, path + '/acceptanceIds'),
    exitCode,
    result: member(outcome.result, path + '/result', ['passed', 'failed', 'not_run'] as const),
    evidenceRef: text(outcome.evidenceRef, path + '/evidenceRef'),
  };
  // `exactOptionalPropertyTypes` distinguishes an absent property from one set to
  // undefined, and the shared validator reads `Object.hasOwn`. Build the property only
  // when it is genuinely present, so a round trip does not invent a termination field.
  if (!Object.hasOwn(outcome, 'termination') || outcome.termination === undefined) return base;
  const at = path + '/termination';
  const termination = record(outcome.termination, at);
  return {
    ...base,
    termination: {
      kind: member(termination.kind, at + '/kind', ['timeout', 'killed', 'interrupted'] as const),
      detail: text(termination.detail, at + '/detail'),
    },
  };
}

/** Digest of the resolved runner image, e.g. `sha256:<64 lowercase hex>`. */
function imageDigest(value: unknown, path: string): string {
  const raw = text(value, path);
  if (!IMAGE_DIGEST_PATTERN.test(raw)) {
    throw new AnalysisInputError(
      'MUTABLE_IMAGE_REFERENCE',
      path,
      'Expected an immutable resolved image digest of the form sha256:<64 lowercase hex>; a tag is not an identity.',
    );
  }
  return raw;
}

function parseLeftOut(value: unknown, path: string): NonNullable<ExecutionEvidence['leftOut']> {
  const leftOut = record(value, path);
  return {
    paths: list(leftOut.paths, path + '/paths').map((entry, index) => text(entry, path + '/paths/' + String(index))),
    count: integer(leftOut.count, path + '/count', 1),
  };
}

/**
 * What apps/runner reports back about one attempt.
 *
 * `candidateDigest` (what was verified) and `attemptId` (which execution) are separate
 * fields and are never collapsed: a retry of the same candidate produces the same digest
 * and a different attempt.
 */
export function parseExecutionEvidence(value: unknown, path: string): ExecutionEvidence {
  const evidence = record(value, path);
  return {
    candidateDigest: hex64(evidence.candidateDigest, path + '/candidateDigest'),
    attemptId: identifier(evidence.attemptId, path + '/attemptId'),
    epochId: identifier(evidence.epochId, path + '/epochId'),
    specRevision: integer(evidence.specRevision, path + '/specRevision', 0),
    snapshotHashes: list(evidence.snapshotHashes, path + '/snapshotHashes').map((hash, index) =>
      hex64(hash, path + '/snapshotHashes/' + String(index)),
    ),
    checkProfileDigest: hex64(evidence.checkProfileDigest, path + '/checkProfileDigest'),
    executedImageDigest: imageDigest(evidence.executedImageDigest, path + '/executedImageDigest'),
    status: member(evidence.status, path + '/status', CANDIDATE_STATUSES),
    excludedSessions: identifiers(evidence.excludedSessions, path + '/excludedSessions'),
    ...(evidence.leftOut === undefined ? {} : { leftOut: parseLeftOut(evidence.leftOut, path + '/leftOut') }),
    checks: list(evidence.checks, path + '/checks').map((check, index) =>
      parseCheckOutcome(check, path + '/checks/' + String(index)),
    ),
  };
}

/**
 * Adopt the server-resolved job and approved profile.
 *
 * Their shape is established by the SHARED validators, which own those types; this file
 * only translates their typed problems into the local `AnalysisInputError` so a caller
 * sees one error vocabulary. Writing a second parser for them here would be exactly the
 * duplicated authority the adoption is meant to remove.
 */
function adoptRunnerJob(value: unknown, path: string): RunnerJob | null {
  if (value === null || value === undefined) return null;
  const problems = runnerJobProblems(value);
  const first = problems[0];
  if (first !== undefined) {
    throw new AnalysisInputError(first.code, path, first.detail);
  }
  return value as RunnerJob;
}

function adoptCheckProfile(value: unknown, path: string): CheckProfile | null {
  if (value === null || value === undefined) return null;
  const problems = approvedProfileProblems(value);
  const first = problems[0];
  if (first !== undefined) {
    throw new AnalysisInputError(first.code, path, first.detail);
  }
  return value as CheckProfile;
}

export function parseCandidateInputs(value: unknown): CandidateInputs {
  const inputs = record(value, '');
  const snapshots = list(inputs.snapshots, '/snapshots').map((snapshot, index) =>
    parseSnapshotSummary(snapshot, '/snapshots/' + String(index)),
  );
  const seen = new Set<string>();
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.sessionId)) {
      throw new AnalysisInputError(
        'DUPLICATE_SNAPSHOT',
        '/snapshots',
        'Exactly one latest snapshot per session is expected; got two for ' + snapshot.sessionId + '.',
      );
    }
    seen.add(snapshot.sessionId);
  }
  return {
    projectId: identifier(inputs.projectId, '/projectId'),
    epochId: identifier(inputs.epochId, '/epochId'),
    job: adoptRunnerJob(inputs.job, '/job'),
    approvedProfile: adoptCheckProfile(inputs.approvedProfile, '/approvedProfile'),
    scopes: list(inputs.scopes, '/scopes').map((scope, index) => parseDeclaredScope(scope, '/scopes/' + String(index))),
    snapshots,
    evidence: list(inputs.evidence, '/evidence').map((item, index) =>
      parseExecutionEvidence(item, '/evidence/' + String(index)),
    ),
  };
}
