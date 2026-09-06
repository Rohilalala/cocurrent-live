/**
 * PROPOSED server-resolved RunnerJob and candidate/profile identity.
 * Provisional, pending coordinator and owner review. Not a wire object: this is
 * an internal boundary between the server (producer) and apps/runner (consumer).
 *
 * Answers aditya-2's RUN-01-02 requests J1-J4. Nothing here pulls, executes or
 * inspects an image; a digest-shaped string is an ASSERTION about which image was
 * approved, never proof that that image ran.
 *
 * Why a resolved job rather than widening the public `Candidate`: a `Candidate`
 * references persisted snapshots by hash only, and each persisted `Snapshot`
 * already carries sessionId, sequence, epochId and baseCommit. Copying those into
 * the public object would create two independently writable sources of
 * participant truth. The runner must never derive its own baseline from a
 * participant declaration.
 */
import { canonicalHash, canonicalJson } from "./canonical.js";
import { comparePaths } from "./snapshot.js";
import type { BoundaryProblem } from "./boundaries.js";

/** Immutable image identity. A mutable tag such as `node:22` must not qualify. */
export const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const COMMIT = /^[a-f0-9]{40,64}$/;

/**
 * Which kind of container identity `runnerImageDigest` denotes.
 *
 * These are NOT interchangeable, and conflating them means the runner can
 * execute something other than the approved image while every string still
 * "looks like" a digest:
 *
 *  - `registry-manifest`: digest of a single-platform manifest. What
 *    `docker pull image@sha256:...` resolves and what a registry serves.
 *  - `registry-index`: digest of a multi-platform index/manifest list. Selects a
 *    DIFFERENT per-platform manifest on each architecture, so it does not pin
 *    the bytes that actually run.
 *  - `local-config`: the local image config ID reported by `docker images
 *    --digests`/`Image` in an inspect. Local-only; it does not round-trip to a
 *    registry.
 *
 * PROPOSED for the pilot: the approved profile pins `registry-manifest` for the
 * single supported platform, and the runner must compare the identity it
 * actually resolved against that value before executing. Recorded here as a
 * proposal for Coordinator 1; see the report's open questions.
 */
export type ImageIdentityKind = "registry-manifest" | "registry-index" | "local-config";

export const PROPOSED_IMAGE_IDENTITY_KIND: ImageIdentityKind = "registry-manifest";

/** Exactly one selected snapshot per participating session. */
export interface RunnerJobParticipant {
  readonly sessionId: string;
  readonly manifestHash: string;
  readonly sequence: number;
}

/**
 * A job the server has fully resolved. Every field is server-authoritative.
 *
 * Assumes the server has already: authenticated the requester, confirmed project
 * membership, resolved each `manifestHash` to a persisted snapshot in THIS
 * project, verified each resolved manifest's own hash, and confirmed each
 * snapshot's epoch and baseline agree with the job.
 */
export interface RunnerJob {
  readonly projectId: string;
  readonly epochId: string;
  /** Authoritative baseline B. The runner never chooses this. */
  readonly baseCommit: string;
  readonly specRevision: number;
  readonly participants: readonly RunnerJobParticipant[];
  readonly checkProfileDigest: string;
  /** Approved resolved image identity; see ImageIdentityKind. */
  readonly runnerImageDigest: string;
  readonly imageIdentityKind: ImageIdentityKind;
  readonly policyVersion: string;
}

/**
 * Candidate identity ordering.
 *
 * docs/VERIFICATION.md says snapshot hashes are "sorted by session ID". A helper
 * that sorts the bare hash strings agrees only by coincidence. The golden vector
 * in ./fixtures.ts uses session.api -> f000... and session.ui -> 0000... so the
 * two orderings genuinely disagree and the mistake cannot pass unnoticed.
 */
export function orderParticipants(
  participants: readonly RunnerJobParticipant[],
): RunnerJobParticipant[] {
  return participants.toSorted((a, b) => comparePaths(a.sessionId, b.sessionId));
}

/** Snapshot hashes in session-ID order, as the candidate identity requires. */
export function candidateSnapshotHashes(job: RunnerJob): string[] {
  return orderParticipants(job.participants).map((p) => p.manifestHash);
}

/**
 * Canonical pre-image of the candidate identity.
 *
 * Set-like arrays are ORDERED EXPLICITLY rather than left in submission order:
 * `participants` by sessionId. Ordering is part of the identity contract, so two
 * servers that discovered the same participants in a different order agree.
 * `sequence` is included because the same session at a different sequence is a
 * different candidate even when its manifest hash repeats after a revert.
 */
export function candidatePreImage(job: RunnerJob): string {
  return canonicalJson({
    policyVersion: job.policyVersion,
    projectId: job.projectId,
    epochId: job.epochId,
    baseCommit: job.baseCommit,
    specRevision: job.specRevision,
    checkProfileDigest: job.checkProfileDigest,
    runnerImageDigest: job.runnerImageDigest,
    imageIdentityKind: job.imageIdentityKind,
    participants: orderParticipants(job.participants).map((p) => ({
      sessionId: p.sessionId,
      manifestHash: p.manifestHash,
      sequence: p.sequence,
    })),
  });
}

/** Lowercase hex SHA-256 of the candidate pre-image. */
export function candidateDigest(job: RunnerJob): string {
  return canonicalHash(JSON.parse(candidatePreImage(job)) as unknown);
}

/**
 * Producer obligations, checked before a job is handed to the runner. Returns
 * every problem so a caller sees the whole picture rather than the first failure.
 */
export function runnerJobProblems(job: RunnerJob): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  if (!ID.test(job.projectId)) bad("BAD_PROJECT_ID", "projectId is not a bounded identifier");
  if (!ID.test(job.epochId)) bad("BAD_EPOCH_ID", "epochId is not a bounded identifier");
  if (!COMMIT.test(job.baseCommit)) bad("BAD_BASE_COMMIT", "baseCommit is not a hex commit id");
  if (!Number.isInteger(job.specRevision) || job.specRevision < 0) {
    bad("BAD_SPEC_REVISION", "specRevision must be an integer >= 0");
  }
  if (!SHA256_HEX.test(job.checkProfileDigest)) {
    bad("BAD_PROFILE_DIGEST", "checkProfileDigest must be lowercase sha-256 hex");
  }
  if (!IMAGE_DIGEST_PATTERN.test(job.runnerImageDigest)) {
    // A mutable tag would let a different image masquerade as the approved one.
    bad(
      "MUTABLE_IMAGE_REFERENCE",
      "runnerImageDigest must match ^sha256:[a-f0-9]{64}$; a tag is not an immutable identity",
    );
  }
  if (job.imageIdentityKind === "registry-index") {
    bad(
      "AMBIGUOUS_IMAGE_IDENTITY",
      "a multi-platform index digest selects a different per-platform manifest on each architecture and does not pin the executed bytes",
    );
  }

  if (job.participants.length === 0) {
    bad("NO_PARTICIPANTS", "a candidate must select at least one participant snapshot");
  }
  const seen = new Set<string>();
  for (const p of job.participants) {
    if (seen.has(p.sessionId)) {
      bad(
        "DUPLICATE_SESSION",
        `session ${p.sessionId} is selected more than once; exactly one snapshot per session`,
      );
    }
    seen.add(p.sessionId);
    if (!ID.test(p.sessionId)) bad("BAD_SESSION_ID", `session id ${p.sessionId} is not bounded`);
    if (!SHA256_HEX.test(p.manifestHash)) {
      bad("BAD_MANIFEST_HASH", `manifest hash for ${p.sessionId} is not lowercase sha-256 hex`);
    }
    if (!Number.isInteger(p.sequence) || p.sequence < 1) {
      bad("BAD_SEQUENCE", `sequence for ${p.sessionId} must be an integer >= 1`);
    }
  }
  if (job.policyVersion !== "0.2.0") {
    bad("BAD_POLICY_VERSION", "policyVersion must be 0.2.0 for this protocol revision");
  }
  return problems;
}

/**
 * Consumer obligation: a resolved snapshot must agree with the job it was
 * selected for, checked BEFORE any Git write.
 */
export interface ResolvedSnapshotIdentity {
  readonly projectId: string;
  readonly sessionId: string;
  readonly epochId: string;
  readonly baseCommit: string;
  readonly manifestHash: string;
  readonly sequence: number;
}

export function snapshotAgreesWithJob(
  job: RunnerJob,
  snapshot: ResolvedSnapshotIdentity,
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  if (snapshot.projectId !== job.projectId) {
    problems.push({ code: "project_mismatch", detail: "snapshot belongs to another project" });
  }
  if (snapshot.epochId !== job.epochId) {
    problems.push({ code: "epoch_mismatch", detail: "snapshot was captured under another epoch" });
  }
  if (snapshot.baseCommit !== job.baseCommit) {
    problems.push({
      code: "baseline_mismatch",
      detail: "snapshot declares a different baseline than the job's authoritative B",
    });
  }
  const selected = job.participants.find((p) => p.sessionId === snapshot.sessionId);
  if (selected === undefined) {
    problems.push({
      code: "session_not_selected",
      detail: "session is not part of this candidate",
    });
  } else {
    if (selected.manifestHash !== snapshot.manifestHash) {
      problems.push({
        code: "manifest_mismatch",
        detail: "resolved manifest hash differs from the selected hash",
      });
    }
    if (selected.sequence !== snapshot.sequence) {
      problems.push({
        code: "sequence_mismatch",
        detail: "resolved sequence differs from the selected sequence",
      });
    }
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/* Approved check profile identity (J3)                                        */
/* -------------------------------------------------------------------------- */

/**
 * Canonical pre-image of an approved check profile.
 *
 * The digest identifies the approved profile CONTENT, so it covers the image,
 * the fixture digest, every command and every limit. Order rules, stated
 * explicitly because the schema does not:
 *
 *  - `commands` keeps its authored order: it is a check SEQUENCE, not a set.
 *  - `argv` keeps its authored order: reordering arguments changes the command.
 *  - `acceptanceIds` is SET-LIKE and is sorted by code point before hashing, so
 *    two authors who listed the same acceptance criteria in a different order
 *    produce the same profile identity.
 *
 * No transport, credential or registry-location metadata enters the pre-image.
 */
export interface CheckProfileCommand {
  readonly checkId: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly acceptanceIds: readonly string[];
}

export interface CheckProfile {
  readonly schemaVersion: string;
  readonly profileId: string;
  readonly runnerImageDigest: string;
  readonly fixtureDigest: string;
  readonly commands: readonly CheckProfileCommand[];
  readonly limits: Readonly<Record<string, number | string>>;
}

export function checkProfilePreImage(profile: CheckProfile): string {
  return canonicalJson({
    schemaVersion: profile.schemaVersion,
    profileId: profile.profileId,
    runnerImageDigest: profile.runnerImageDigest,
    fixtureDigest: profile.fixtureDigest,
    // Sequence order preserved.
    commands: profile.commands.map((c) => ({
      checkId: c.checkId,
      executable: c.executable,
      // argv order is semantic.
      argv: [...c.argv],
      cwd: c.cwd,
      // set-like: ordered explicitly.
      acceptanceIds: [...c.acceptanceIds].toSorted(comparePaths),
    })),
    limits: { ...profile.limits },
  });
}

export function checkProfileDigest(profile: CheckProfile): string {
  return canonicalHash(JSON.parse(checkProfilePreImage(profile)) as unknown);
}

/**
 * The executed image must be the approved resolved image.
 *
 * This compares two assertions. It proves the runner was CONFIGURED with the
 * approved identity; it does not prove the image with that digest is what
 * actually executed, which only the container runtime can attest.
 */
export function executedImageMatchesApproved(
  approvedDigest: string,
  executedDigest: string,
): BoundaryProblem[] {
  if (!IMAGE_DIGEST_PATTERN.test(approvedDigest)) {
    return [{ code: "MUTABLE_IMAGE_REFERENCE", detail: "approved image identity is not a digest" }];
  }
  if (!IMAGE_DIGEST_PATTERN.test(executedDigest)) {
    return [{ code: "MUTABLE_IMAGE_REFERENCE", detail: "executed image identity is not a digest" }];
  }
  if (approvedDigest !== executedDigest) {
    return [
      {
        code: "IMAGE_MISMATCH",
        detail: "the executed image identity differs from the approved resolved image",
      },
    ];
  }
  return [];
}
