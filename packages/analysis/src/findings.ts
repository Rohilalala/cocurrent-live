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
 * A risk finding (candidateId null) is recomputed from current declared scope and saved
 * source, so its absence is newer relevant evidence and resolves it, provided the current
 * computation ran against a revision at least as new as the finding. A recomputation
 * against an older approved revision is not newer evidence and leaves the finding open.
 *
 * A finding produced by an executed check is different: its absence only means no current
 * candidate reported it again. It is resolved solely when a candidate matching the current
 * source passed the same check. Otherwise it becomes `historical`, never `resolved`, so a
 * stale or missing result can never present itself as a fix.
 */
export function reconcileFindings(previous: Finding[], current: Finding[], context: ReconcileContext): Finding[] {
  const currentIds = new Set(current.map((finding) => finding.id));
  const verified = new Set(context.verifiedCheckIds);
  const output: Finding[] = [...current];
  for (const stale of previous) {
    if (currentIds.has(stale.id)) continue;
    if (stale.state !== 'open') {
      output.push(stale);
      continue;
    }
    if (stale.candidateId === null) {
      output.push(context.atRevision >= stale.revision ? { ...stale, state: 'resolved' } : stale);
      continue;
    }
    const provenFixed = stale.affectedIds.some((id) => verified.has(id));
    output.push({ ...stale, state: provenFixed ? 'resolved' : 'historical' });
  }
  return sortFindings(output);
}
