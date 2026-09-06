/**
 * Finding construction, deterministic ordering and reconciliation.
 *
 * Rule R17: a finding names the affected records, evidence, revision, severity and
 * action; duplicates collapse on a stable key; findings clear only through newer
 * relevant evidence. Rule R09: evidence bound to an older revision is historical and
 * must never turn a current finding green.
 */
import type { Finding } from './types.ts';
import { sortUnique } from './paths.ts';

/** Upper bound on paths carried inside one finding; the summary keeps the true total. */
export const MAX_PATHS_PER_FINDING = 20;

const SEVERITY_RANK: Record<Finding['severity'], number> = { blocking: 0, warning: 1, info: 2 };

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
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(compare);
}

/**
 * Collapse findings that share a stable identifier. Identical subjects merge their
 * affected records, paths and evidence instead of appearing twice.
 */
export function dedupeFindings(findings: Finding[]): Finding[] {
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

/** What the current computation established, used when clearing older findings. */
export type ReconcileContext = {
  /** Approved revision the current computation ran against. */
  atRevision: number;
  /** Check ids proven by a candidate whose identity matches the current source. */
  verifiedCheckIds: string[];
};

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
 * - a finding produced by an executed check is resolved only when a candidate matching the
 *   current source passed the same check, and otherwise becomes `historical`, never
 *   `resolved`, so a stale, inconsistent or missing result cannot present itself as a fix.
 *
 * Limit: `atRevision` orders observations across approved revisions only. It cannot order
 * two observations inside one revision, and this package deliberately invents no wall-clock
 * timestamp for that. Until an explicit ordering token is agreed through the contract
 * process, the caller (apps/server) must serialise reconciliation per project and discard
 * an obsolete call rather than applying it out of order.
 */
export function reconcileFindings(previous: Finding[], current: Finding[], context: ReconcileContext): Finding[] {
  const currentById = new Map(current.map((finding) => [finding.id, finding]));
  const verified = new Set(context.verifiedCheckIds);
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
    const provenFixed = stale.affectedIds.some((id) => verified.has(id));
    output.push({ ...stale, state: provenFixed ? 'resolved' : 'historical' });
  }

  for (const finding of current) {
    if (!superseded.has(finding.id)) output.push(finding);
  }
  return sortFindings(output);
}
