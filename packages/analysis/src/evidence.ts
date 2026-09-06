/**
 * Currency of executed check evidence.
 *
 * docs/VERIFICATION.md: a pass proves only its exact candidate inputs, and any relevant
 * change makes that pass historical. Candidate identity is epoch, ordered snapshot
 * hashes, approved specification revision, check-profile digest and runner image, so
 * evidence is applied only when its identity still matches the observed source.
 */
import type { CheckExecutionEvidence, IgnoredEvidence, IgnoredEvidenceReason, SnapshotSummary } from './types.ts';

export type CurrencyContext = {
  epochId: string;
  specRevision: number;
  activeCheckProfileDigest: string | null;
  snapshots: SnapshotSummary[];
};

export type EvidenceCurrency =
  | { current: true }
  | { current: false; reason: IgnoredEvidenceReason; detail: string };

function sameSet(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Sorted manifest hashes of the snapshots that a current candidate must have contained. */
export function currentSnapshotHashes(snapshots: SnapshotSummary[]): string[] {
  return [...new Set(snapshots.map((snapshot) => snapshot.manifestHash))].sort();
}

export function evidenceCurrency(evidence: CheckExecutionEvidence, context: CurrencyContext): EvidenceCurrency {
  if (evidence.epochId !== context.epochId) {
    return {
      current: false,
      reason: 'EPOCH_MISMATCH',
      detail: 'Evidence was produced on epoch ' + evidence.epochId + '; the project baseline is ' + context.epochId + '.',
    };
  }
  if (evidence.specRevision !== context.specRevision) {
    return {
      current: false,
      reason: 'SPEC_REVISION_MISMATCH',
      detail:
        'Evidence was produced against approved revision ' +
        String(evidence.specRevision) +
        '; the active revision is ' +
        String(context.specRevision) +
        '.',
    };
  }
  if (context.activeCheckProfileDigest === null) {
    return {
      current: false,
      reason: 'PROFILE_DIGEST_MISMATCH',
      detail: 'No approved check profile is active, so no executed result can describe the current source.',
    };
  }
  if (evidence.checkProfileDigest !== context.activeCheckProfileDigest) {
    return {
      current: false,
      reason: 'PROFILE_DIGEST_MISMATCH',
      detail: 'Evidence used check-profile digest ' + evidence.checkProfileDigest + ', which is not the approved one.',
    };
  }
  const expected = currentSnapshotHashes(context.snapshots);
  if (!sameSet(evidence.snapshotHashes, expected)) {
    return {
      current: false,
      reason: 'SNAPSHOT_SET_MISMATCH',
      detail:
        'Evidence covered ' +
        String(evidence.snapshotHashes.length) +
        ' snapshot manifest(s) that are not the latest set of ' +
        String(expected.length) +
        '; saved source changed after the run.',
    };
  }
  return { current: true };
}

export function ignoredEvidence(evidence: CheckExecutionEvidence, currency: EvidenceCurrency): IgnoredEvidence | null {
  if (currency.current) return null;
  return { candidateId: evidence.candidateId, reason: currency.reason, detail: currency.detail };
}
