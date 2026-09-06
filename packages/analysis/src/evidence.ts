/**
 * Currency of executed check evidence.
 *
 * docs/VERIFICATION.md: a pass proves only its exact candidate inputs, and any relevant
 * change makes that pass historical. Candidate identity is epoch, ordered participant
 * snapshot identities, approved specification revision, immutable check-profile digest,
 * runner-image digest and policy version.
 *
 * WHAT CHANGED. This module used to compare a bounded subset of that identity, and in
 * particular compared covered manifest hashes as a MULTISET: it built the expected list in
 * canonical session-ID order and then threw that order away, so a record covering the right
 * manifests in the wrong order was accepted and the ordering was merely disclosed through
 * `identityGaps`. The runner image was likewise only compared when the caller happened to
 * supply an approved digest.
 *
 * Both are now enforced against the server-resolved `RunnerJob`, using the shared helpers
 * that own those rules: `candidateSnapshotHashes` for the session-ordered hash sequence,
 * `candidateDigest` for whole-candidate identity, and `executedImageMatchesApproved` for
 * the image. A mismatched or reordered record is REFUSED under a stated reason; it is never
 * silently reordered and never re-admitted under its old candidate identity.
 *
 * What is still NOT established here, and is not claimed anywhere: that the resolved job
 * and the approved profile came from trusted storage, that a human approved that profile,
 * and that the image with the approved digest is what actually executed. Those are server,
 * approval and container-runtime facts.
 */
import type { CheckProfile, ExecutionEvidence, RunnerJob } from '@cocurrent/contracts';
import {
  candidateDigest,
  candidateSnapshotHashes,
  checkProfileDigest,
  executedImageMatchesApproved,
  orderParticipants,
} from '@cocurrent/contracts';
import type { IgnoredEvidence, IgnoredEvidenceReason, SnapshotSummary } from './types.js';

export type CurrencyContext = {
  epochId: string;
  specRevision: number;
  /**
   * The server-resolved current job. Null is a GAP, never a permission: without it the
   * candidate identity cannot be established and the evidence is ignored.
   */
  job: RunnerJob | null;
  /**
   * The approved check profile, from server approval storage. Its digest is RECOMPUTED
   * from its content, so altered content cannot keep the job's digest.
   */
  approvedProfile: CheckProfile | null;
  snapshots: readonly SnapshotSummary[];
};

export type EvidenceCurrency =
  | { current: true; identityGaps: string[] }
  | { current: false; reason: IgnoredEvidenceReason; detail: string };

function refuse(reason: IgnoredEvidenceReason, detail: string): EvidenceCurrency {
  return { current: false, reason, detail };
}

/**
 * Manifest hashes a current candidate must have covered, in the canonical session-ID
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
 * Retained for callers that hold only observed snapshots. The authority for a candidate's
 * hash sequence is `candidateSnapshotHashes(job)`, and `evidenceCurrency` uses that.
 */
export function currentSnapshotHashes(snapshots: readonly SnapshotSummary[]): string[] {
  return [...snapshots]
    .toSorted((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0))
    .map((snapshot) => snapshot.manifestHash);
}

function sameMultiset(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].toSorted();
  const b = [...right].toSorted();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Does the resolved job still describe the source analysis actually observed?
 *
 * Compares the SESSION-TO-SNAPSHOT ASSOCIATION, not a bag of hashes: a job that selected
 * session.api's manifest for session.ui is refused even though the multiset of hashes is
 * identical. Sessions are compared in canonical order and both sides must agree exactly.
 */
function jobMatchesObservedSource(job: RunnerJob, snapshots: readonly SnapshotSummary[]): string | null {
  const observed = new Map<string, string>();
  for (const snapshot of snapshots) observed.set(snapshot.sessionId, snapshot.manifestHash);
  const selected = orderParticipants(job.participants);

  const missing = selected.filter((participant) => !observed.has(participant.sessionId));
  if (missing.length > 0) {
    return (
      'the job selected session(s) ' +
      missing.map((participant) => participant.sessionId).join(', ') +
      ' for which no current snapshot was observed'
    );
  }
  const moved = selected.filter((participant) => observed.get(participant.sessionId) !== participant.manifestHash);
  if (moved.length > 0) {
    return (
      'session(s) ' +
      moved.map((participant) => participant.sessionId).join(', ') +
      ' saved source after this candidate was built, so the selected manifest is no longer the latest'
    );
  }
  return null;
}

/**
 * Is this evidence about the current source, under the current approved profile and job?
 *
 * Every comparison is against server-resolved identity. The order of the checks is chosen
 * so the most specific cause is reported: a caller debugging a refusal is told which part
 * of candidate identity moved, not merely that something did.
 */
export function evidenceCurrency(evidence: ExecutionEvidence, context: CurrencyContext): EvidenceCurrency {
  const { job, approvedProfile } = context;
  if (job === null || approvedProfile === null) {
    return refuse(
      'IDENTITY_UNRESOLVED',
      'Candidate identity cannot be established: the server supplied ' +
        (job === null ? 'no resolved runner job' : 'no approved check profile') +
        '. Evidence is retained and applied to nothing.',
    );
  }

  // The approved profile must be the one this job was approved under, established by
  // RECOMPUTING its digest from its content rather than trusting the label it carries.
  if (checkProfileDigest(approvedProfile) !== job.checkProfileDigest) {
    return refuse(
      'PROFILE_DIGEST_MISMATCH',
      'The supplied approved profile does not hash to the job check-profile digest, so it is not the profile this candidate was approved under.',
    );
  }

  // The job itself must describe the current project state and the observed source.
  if (job.epochId !== context.epochId) {
    return refuse(
      'EPOCH_MISMATCH',
      'The resolved job is on epoch ' + job.epochId + '; the project baseline is ' + context.epochId + '.',
    );
  }
  if (job.specRevision !== context.specRevision) {
    return refuse(
      'SPEC_REVISION_MISMATCH',
      'The resolved job is bound to approved revision ' +
        String(job.specRevision) +
        '; the active revision is ' +
        String(context.specRevision) +
        '.',
    );
  }
  const sourceDrift = jobMatchesObservedSource(job, context.snapshots);
  if (sourceDrift !== null) {
    return refuse('PARTICIPANT_SNAPSHOT_MISMATCH', 'Candidate identity no longer matches observed source: ' + sourceDrift + '.');
  }

  // The evidence must describe exactly that job.
  if (evidence.epochId !== job.epochId) {
    return refuse(
      'EPOCH_MISMATCH',
      'Evidence was produced on epoch ' + evidence.epochId + '; the candidate is on ' + job.epochId + '.',
    );
  }
  if (evidence.specRevision !== job.specRevision) {
    return refuse(
      'SPEC_REVISION_MISMATCH',
      'Evidence was produced against approved revision ' +
        String(evidence.specRevision) +
        '; the candidate is bound to ' +
        String(job.specRevision) +
        '.',
    );
  }
  if (evidence.checkProfileDigest !== job.checkProfileDigest) {
    return refuse(
      'PROFILE_DIGEST_MISMATCH',
      'Evidence used check-profile digest ' + evidence.checkProfileDigest + ', which is not the approved one.',
    );
  }
  const imageProblems = executedImageMatchesApproved(job.runnerImageDigest, evidence.executedImageDigest);
  if (imageProblems.length > 0) {
    return refuse(
      'RUNNER_IMAGE_MISMATCH',
      'Executed image identity is not the approved resolved image (' +
        imageProblems.map((problem) => problem.code).join(', ') +
        '): ' +
        (imageProblems[0]?.detail ?? 'no detail supplied') +
        '.',
    );
  }

  // Ordering is enforced BEFORE the whole-candidate digest so a reordered record is named
  // as reordered rather than reported as an opaque digest mismatch.
  const expected = candidateSnapshotHashes(job);
  const covered = evidence.snapshotHashes;
  const sameSequence = covered.length === expected.length && expected.every((hash, index) => covered[index] === hash);
  if (!sameSequence) {
    if (sameMultiset(covered, expected)) {
      return refuse(
        'SNAPSHOT_ORDER_MISMATCH',
        'Evidence covers the right manifests but not in the canonical session-ID order of the candidate identity. ' +
          'The record is refused; it is not reordered and re-admitted under its old candidate identity. ' +
          'An authoritative producer must rebuild it as a new candidate.',
      );
    }
    return refuse(
      'SNAPSHOT_SET_MISMATCH',
      'Evidence covered ' +
        String(covered.length) +
        ' snapshot manifest(s) that are not the candidate selection of ' +
        String(expected.length) +
        '; saved source changed after the run.',
    );
  }

  if (evidence.candidateDigest !== candidateDigest(job)) {
    return refuse(
      'CANDIDATE_MISMATCH',
      'Evidence does not describe this candidate identity: its digest differs from the digest of the resolved job ' +
        'even though epoch, revision, profile, image and snapshot sequence agree, so some other identity input moved ' +
        '(base commit, policy version or image identity kind).',
    );
  }

  // Nothing about candidate identity is left unchecked here any more. The image comparison
  // and the session-ordered hash sequence, which were previously disclosed gaps, are both
  // enforced above. What remains unproven is provenance, not identity, and it is reported
  // through ANALYSIS_NOT_PROVEN rather than as an identity gap.
  return { current: true, identityGaps: [] };
}

export function ignoredEvidence(evidence: ExecutionEvidence, currency: EvidenceCurrency): IgnoredEvidence | null {
  if (currency.current) return null;
  return {
    candidateDigest: evidence.candidateDigest,
    attemptId: evidence.attemptId,
    reason: currency.reason,
    detail: currency.detail,
  };
}
