/**
 * Currency of executed check evidence.
 *
 * docs/VERIFICATION.md: a pass proves only its exact candidate inputs, and any relevant
 * change makes that pass historical. Candidate identity is epoch, ordered participant
 * snapshot identities, approved specification revision, immutable check-profile digest,
 * runner-image digest and policy version.
 *
 * What this module checks locally is a bounded subset of that identity: epoch, approved
 * revision, check-profile digest, and that the covered manifest hashes are exactly the
 * multiset of current snapshot hashes. It does NOT establish complete candidate identity.
 * Canonical session-ID ordering and the runner image are reported as identity gaps unless
 * the caller supplies the approved image digest; enforcing them is the authoritative
 * upstream boundary's job (apps/server against the approved profile). See the ANA-01
 * correction report for the contract request covering the missing identity inputs.
 */
import type { CheckExecutionEvidence, IgnoredEvidence, IgnoredEvidenceReason, SnapshotSummary } from './types.ts';

export type CurrencyContext = {
  epochId: string;
  specRevision: number;
  activeCheckProfileDigest: string | null;
  /**
   * Runner image digest of the approved check profile. Optional: an omitted or null value
   * means analysis cannot compare image identity and reports that as an identity gap
   * rather than assuming the image matched.
   */
  activeRunnerImageDigest?: string | null;
  snapshots: SnapshotSummary[];
};

export type EvidenceCurrency =
  | { current: true; identityGaps: string[] }
  | { current: false; reason: IgnoredEvidenceReason; detail: string };

function sameMultiset(left: string[], right: string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Manifest hashes a current candidate must have covered, built in the canonical session-ID
 * order of docs/VERIFICATION.md.
 *
 * Multiplicity is preserved defensively rather than deduplicated, so a malformed or
 * untrusted input that repeats one digest cannot silently shrink into an apparently
 * complete set. That is a defensive choice, not a claim that legitimate identical overlays
 * produce duplicate hashes: docs/SNAPSHOTS.md hashes the whole canonical manifest excluding
 * only manifestHash, and that pre-image includes sessionId, so two sessions saving byte
 * identical files still yield distinct manifest hashes. Equal digests from distinct sessions
 * would be a SHA-256 collision. See fixtures/manifest-identity/ for the executed vector.
 *
 * Building this list in session order does not mean the comparison enforces that order; the
 * comparator below is a multiset comparison and the ordering stays a disclosed identity gap.
 */
export function currentSnapshotHashes(snapshots: SnapshotSummary[]): string[] {
  return [...snapshots]
    .sort((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0))
    .map((snapshot) => snapshot.manifestHash);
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
  const approvedImage = context.activeRunnerImageDigest ?? null;
  if (approvedImage !== null && evidence.runnerImageDigest !== approvedImage) {
    return {
      current: false,
      reason: 'RUNNER_IMAGE_MISMATCH',
      detail: 'Evidence was produced by runner image ' + evidence.runnerImageDigest + ', not the approved image.',
    };
  }
  const expected = currentSnapshotHashes(context.snapshots);
  if (!sameMultiset(evidence.snapshotHashes, expected)) {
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
  const identityGaps: string[] = [];
  if (approvedImage === null) {
    identityGaps.push(
      'runnerImageDigest of candidate ' +
        evidence.candidateId +
        ' was not compared: the approved profile image digest was not supplied to analysis.',
    );
  }
  if (!expected.every((hash, index) => evidence.snapshotHashes[index] === hash)) {
    identityGaps.push(
      'snapshotHashes of candidate ' +
        evidence.candidateId +
        ' cover the right manifests but not in the canonical session-ID order of docs/VERIFICATION.md; ' +
        'ordering is validated by the authoritative upstream boundary, not here.',
    );
  }
  return { current: true, identityGaps };
}

export function ignoredEvidence(evidence: CheckExecutionEvidence, currency: EvidenceCurrency): IgnoredEvidence | null {
  if (currency.current) return null;
  return { candidateId: evidence.candidateId, reason: currency.reason, detail: currency.detail };
}
