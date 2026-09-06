/**
 * Finding construction, deterministic ordering and reconciliation.
 *
 * Rule R17: a finding names the affected records, evidence, revision, severity and
 * action; duplicates collapse on a stable key; findings clear only through newer
 * relevant evidence. Rule R09: evidence bound to an older revision is historical and
 * must never turn a current finding green.
 *
 * ## What changed, and why a check-id list was never authority
 *
 * `ReconcileContext` used to be `{ atRevision, verifiedCheckIds }`, and an execution
 * failure resolved when that list contained one of its affected ids. Two persisted
 * failures can name the SAME check while covering different participants, different
 * previous attempts, or different versions of the record, so one list cleared both. That
 * is the defect the coordinator's "clearance is per failure, not per check" decision
 * names, and renaming the list to `clearedCheckIds` would not have fixed it: the shape
 * still could not distinguish two failures.
 *
 * Reconciliation now consumes per-persisted-failure `ClearanceRecord`s produced by the
 * shared `matchFailureClearances`, which runs the shared `decideFailureClearing` once per
 * failure. This package implements NO second clearance algorithm: it re-validates that
 * each supplied record is bound to the finding, version, previous attempt and current
 * attempt it claims, and refuses anything else. A missing, forged, stale or mismatched
 * record PRESERVES the failure.
 *
 * ## What this function is not
 *
 * It proposes a lifecycle transition and persists nothing. The apply transaction is the
 * server's, and it must re-resolve the current source position, the current attempt
 * ordinal and each persisted failure's version inside the same transaction that writes.
 * This local adapter cannot claim that transaction exists, and never asserts it did.
 *
 * Scope-only risk findings (`candidateId === null`) keep their own observation-currency
 * mechanism: they are recomputed from current declared scope and saved source, so their
 * absence at an equal or newer revision resolves them. They are never routed through a
 * clearance, because doing so would require inventing a runner attempt that never
 * happened.
 */
import type { ClearanceRecord } from '@cocurrent/contracts';
import type { Finding } from './types.js';
import { sortUnique } from './paths.js';

/** Upper bound on paths carried inside one finding; the summary keeps the true total. */
export const MAX_PATHS_PER_FINDING = 20;

const SEVERITY_RANK: Record<Finding['severity'], number> = { blocking: 0, warning: 1, info: 2 };

/**
 * Wire-safe reference to a candidate, for `Finding.candidateId`.
 *
 * The approved `protocol.schema.json#/$defs/Finding.candidateId` pattern is
 * `^[a-zA-Z][a-zA-Z0-9._-]{0,95}$`: an identifier that must START WITH A LETTER. A raw
 * candidate digest is 64 lowercase hex characters and begins with a digit roughly six
 * times in ten, so writing the bare digest into that field emits an object the approved
 * schema does not define. This was found by `test/wire-compatibility.test.ts` the first
 * time the shared `candidateDigest` reached a Finding, and the schema is not mine to widen.
 *
 * The prefix is deterministic and reversible, keeps the value inside the pattern and
 * inside the 96-character bound (10 + 64 = 74), and leaves finding IDENTITY untouched:
 * subjects continue to hash the raw digest, so no finding id moves because of this.
 */
export const CANDIDATE_REF_PREFIX = 'candidate.';

export function candidateRef(candidateDigest: string): string {
  return CANDIDATE_REF_PREFIX + candidateDigest;
}

export type FindingDraft = {
  id: string;
  category: Finding['category'];
  severity: Finding['severity'];
  summary: string;
  affectedIds: string[];
  paths: string[];
  candidateId: string | null;
  evidenceRefs: string[];
};

/** Bind a draft to the approved revision it was computed against. */
export function bindFinding(draft: FindingDraft, revision: number): Finding {
  return {
    id: draft.id,
    category: draft.category,
    severity: draft.severity,
    summary: draft.summary,
    affectedIds: sortUnique(draft.affectedIds),
    paths: sortUnique(draft.paths).slice(0, MAX_PATHS_PER_FINDING),
    candidateId: draft.candidateId,
    revision,
    evidenceRefs: sortUnique(draft.evidenceRefs),
    state: 'open',
  };
}

function compare(left: Finding, right: Finding): number {
  const bySeverity = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (bySeverity !== 0) return bySeverity;
  if (left.category !== right.category) return left.category < right.category ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

/** Total, input-order independent ordering: severity, then category, then identifier. */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].toSorted(compare);
}

/**
 * Collapse findings that share a stable identifier. Identical subjects merge their
 * affected records, paths and evidence instead of appearing twice.
 */
export function dedupeFindings(findings: readonly Finding[]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const finding of findings) {
    const existing = merged.get(finding.id);
    if (existing === undefined) {
      merged.set(finding.id, finding);
      continue;
    }
    merged.set(finding.id, {
      ...existing,
      severity:
        SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity] ? finding.severity : existing.severity,
      affectedIds: sortUnique([...existing.affectedIds, ...finding.affectedIds]),
      paths: sortUnique([...existing.paths, ...finding.paths]).slice(0, MAX_PATHS_PER_FINDING),
      evidenceRefs: sortUnique([...existing.evidenceRefs, ...finding.evidenceRefs]),
    });
  }
  return sortFindings([...merged.values()]);
}

/** Why a supplied clearance record was not applied. The failure is preserved in each case. */
export type ClearanceRefusalCode =
  | 'MALFORMED_CLEARANCE'
  | 'NOT_CLEARED'
  | 'DUPLICATE_CLEARANCE'
  | 'UNKNOWN_FINDING'
  | 'NOT_AN_EXECUTION_FINDING'
  | 'FAILURE_VERSION_UNKNOWN'
  | 'FAILURE_VERSION_STALE'
  | 'NOT_THE_CURRENT_ATTEMPT'
  | 'NOT_THE_CURRENT_CANDIDATE'
  | 'NOT_THE_CURRENT_ORDINAL'
  | 'CLEARANCE_SELF_REFERENTIAL';

export type RefusedClearance = {
  findingId: string;
  code: ClearanceRefusalCode;
  detail: string;
};

/**
 * What the current computation established.
 *
 * `clearances` may be populated ONLY from `matchFailureClearances(...).approved`. Every
 * record is re-validated here anyway: these rows reach analysis across a process boundary
 * from the server, where a TypeScript annotation proves nothing, and a caller that hands
 * over the unfiltered `records` array (which contains refusals) must not thereby clear
 * anything.
 *
 * `persistedVersions` is the version of each persisted finding as the caller re-read it.
 * A clearance computed against an older version cannot apply to the newer record.
 *
 * The current attempt identity is carried explicitly so a record produced for a different
 * attempt of the same candidate is refused. A retry shares `candidateDigest` and is still
 * a different attempt.
 */
export type ReconcileContext = {
  /** Approved revision the current computation ran against. */
  atRevision: number;
  clearances: readonly ClearanceRecord[];
  persistedVersions: Readonly<Record<string, number>>;
  currentCandidateDigest: string;
  currentAttemptId: string;
  /** Server-assigned ordinal the server currently regards as authoritative. */
  currentOrdinal: number;
};

export type ReconcileResult = {
  findings: Finding[];
  /** Every clearance that was supplied and not applied, with the reason. */
  refusedClearances: RefusedClearance[];
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Runtime shape check for one clearance record.
 *
 * Accepts `unknown` deliberately: the record is server-resolved internal metadata that
 * crosses a serialization boundary, so a malformed row must produce a typed refusal
 * rather than a TypeError from whatever dereferences it next.
 */
function malformed(record: unknown): string | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return 'clearance record must be an object';
  }
  const r = record as Record<string, unknown>;
  if (!isNonEmptyString(r['findingId'])) return 'findingId must be a non-empty string';
  if (typeof r['cleared'] !== 'boolean') return 'cleared must be a boolean';
  if (!Number.isSafeInteger(r['failureVersion'])) return 'failureVersion must be a safe integer';
  if (!Number.isSafeInteger(r['currentOrdinal'])) return 'currentOrdinal must be a safe integer';
  for (const key of ['previousCandidateDigest', 'previousAttemptId', 'currentCandidateDigest', 'currentAttemptId']) {
    if (!isNonEmptyString(r[key])) return key + ' must be a non-empty string';
  }
  return null;
}

/**
 * Validate every supplied clearance against the findings it claims to clear and the
 * attempt it claims to come from. Returns the finding ids that may be resolved.
 */
function admitClearances(
  previousById: ReadonlyMap<string, Finding>,
  context: ReconcileContext,
): { admitted: Set<string>; refused: RefusedClearance[] } {
  const admitted = new Set<string>();
  const refused: RefusedClearance[] = [];
  const seen = new Set<string>();

  const raw: readonly unknown[] = Array.isArray(context.clearances) ? context.clearances : [];
  for (let index = 0; index < raw.length; index += 1) {
    // Indexed rather than for..of over a possibly sparse array: a hole is not a record.
    const value: unknown = Object.hasOwn(raw, index) ? raw[index] : undefined;
    const shape = malformed(value);
    if (shape !== null) {
      refused.push({
        findingId: '<malformed index ' + String(index) + '>',
        code: 'MALFORMED_CLEARANCE',
        detail: shape + '.',
      });
      continue;
    }
    const record = value as ClearanceRecord;
    const id = record.findingId;

    if (seen.has(id)) {
      refused.push({
        findingId: id,
        code: 'DUPLICATE_CLEARANCE',
        detail: 'more than one clearance was supplied for this finding; one failure gets one decision.',
      });
      admitted.delete(id);
      continue;
    }
    seen.add(id);

    // `approved` is the cleared subset. A record with cleared:false reaching here means
    // the caller passed the unfiltered `records` array, which must clear nothing.
    if (!record.cleared) {
      refused.push({
        findingId: id,
        code: 'NOT_CLEARED',
        detail: 'the shared decision did not clear this failure; the record carries its refusal reasons.',
      });
      continue;
    }

    const finding = previousById.get(id);
    if (finding === undefined) {
      refused.push({
        findingId: id,
        code: 'UNKNOWN_FINDING',
        detail: 'no persisted finding with this id was supplied to reconciliation.',
      });
      continue;
    }
    if (finding.candidateId === null) {
      refused.push({
        findingId: id,
        code: 'NOT_AN_EXECUTION_FINDING',
        detail:
          'this is a scope-only risk finding; it reconciles through observation currency and must not be routed ' +
          'through a failure clearance, which would require an execution attempt that never happened.',
      });
      continue;
    }

    const persisted = Object.hasOwn(context.persistedVersions, id) ? context.persistedVersions[id] : undefined;
    if (!Number.isSafeInteger(persisted)) {
      refused.push({
        findingId: id,
        code: 'FAILURE_VERSION_UNKNOWN',
        detail: 'the caller supplied no re-read version for this persisted finding, so staleness cannot be excluded.',
      });
      continue;
    }
    if (persisted !== record.failureVersion) {
      refused.push({
        findingId: id,
        code: 'FAILURE_VERSION_STALE',
        detail:
          'the clearance was computed against version ' +
          String(record.failureVersion) +
          ' and the persisted record is now version ' +
          String(persisted) +
          '.',
      });
      continue;
    }

    if (record.currentCandidateDigest !== context.currentCandidateDigest) {
      refused.push({
        findingId: id,
        code: 'NOT_THE_CURRENT_CANDIDATE',
        detail: 'the clearance describes a different candidate than the one being reconciled.',
      });
      continue;
    }
    if (record.currentAttemptId !== context.currentAttemptId) {
      refused.push({
        findingId: id,
        code: 'NOT_THE_CURRENT_ATTEMPT',
        detail:
          'the clearance was produced for attempt ' +
          record.currentAttemptId +
          ' and reconciliation is running for attempt ' +
          context.currentAttemptId +
          '; a retry shares the candidate digest and is still a different attempt.',
      });
      continue;
    }
    if (record.currentOrdinal !== context.currentOrdinal) {
      refused.push({
        findingId: id,
        code: 'NOT_THE_CURRENT_ORDINAL',
        detail:
          'the clearance carries ordinal ' +
          String(record.currentOrdinal) +
          ' and the server-assigned current ordinal is ' +
          String(context.currentOrdinal) +
          '.',
      });
      continue;
    }
    if (record.previousAttemptId === record.currentAttemptId) {
      refused.push({
        findingId: id,
        code: 'CLEARANCE_SELF_REFERENTIAL',
        detail: 'the failing attempt and the clearing attempt are the same attempt.',
      });
      continue;
    }
    admitted.add(id);
  }
  return { admitted, refused };
}

/**
 * Merge a previous finding set with a freshly computed one.
 *
 * Revision freshness is applied first, before any same-identifier replacement and before
 * any state transition. An observation made against an older approved revision has no
 * authority over a newer record: it can neither replace it, nor resolve it, nor downgrade
 * its `revision` field. Identifiers stay stable across revisions, so the newer record is
 * kept intact and the older one is discarded rather than written over it.
 *
 * When the current computation is at least as new as the previous record:
 * - a risk finding (candidateId null) is recomputed from current declared scope and saved
 *   source, so its absence is newer relevant evidence and resolves it;
 * - a finding produced by an executed check is resolved ONLY when an admitted per-failure
 *   clearance names it, and otherwise becomes `historical`, never `resolved`. A stale,
 *   inconsistent, missing or merely check-id-matching result cannot present itself as a fix.
 *
 * Limit that has NOT gone away: `atRevision` orders observations across approved revisions
 * only. Ordering two observations inside one revision is the server-assigned attempt
 * ordinal's job, and this package now requires that ordinal to match rather than inventing
 * a wall-clock timestamp for it. The caller must still apply the result inside a
 * transaction that re-checks source, attempt and failure version.
 */
export function reconcileFindings(
  previous: readonly Finding[],
  current: readonly Finding[],
  context: ReconcileContext,
): ReconcileResult {
  const currentById = new Map(current.map((finding) => [finding.id, finding]));
  const previousById = new Map(previous.map((finding) => [finding.id, finding]));
  const { admitted, refused } = admitClearances(previousById, context);
  const output: Finding[] = [];
  const superseded = new Set<string>();

  for (const stale of previous) {
    const replacement = currentById.get(stale.id);
    if (replacement !== undefined) {
      if (replacement.revision >= stale.revision) continue;
      // The current computation is older than the record it would overwrite: keep the newer one.
      superseded.add(stale.id);
      output.push(stale);
      continue;
    }
    if (context.atRevision < stale.revision) {
      // An older observation cannot clear a newer record either.
      output.push(stale);
      continue;
    }
    if (stale.state !== 'open') {
      output.push(stale);
      continue;
    }
    if (stale.candidateId === null) {
      output.push({ ...stale, state: 'resolved' });
      continue;
    }
    output.push({ ...stale, state: admitted.has(stale.id) ? 'resolved' : 'historical' });
  }

  for (const finding of current) {
    if (!superseded.has(finding.id)) output.push(finding);
  }
  return {
    findings: sortFindings(output),
    refusedClearances: refused.toSorted((left, right) => {
      if (left.findingId !== right.findingId) return left.findingId < right.findingId ? -1 : 1;
      return left.code < right.code ? -1 : left.code > right.code ? 1 : 0;
    }),
  };
}
