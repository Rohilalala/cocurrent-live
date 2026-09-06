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
 * All three are immutable content digests; none is a mutable tag. They are still
 * NOT interchangeable, and equating similarly shaped strings is how a runner
 * ends up executing something other than the approved image:
 *
 *  - `registry-index`: digest of a multi-platform index (manifest list). It is
 *    immutable, but it still requires PLATFORM RESOLUTION: the bytes that run
 *    depend on which per-platform manifest the runtime selects.
 *  - `registry-manifest`: digest of one platform's manifest. This pins the bytes
 *    for that platform, which is why the pilot uses it.
 *  - `local-config`: the local image config ID. `docker image ls --digests`
 *    shows the repository digest in its own DIGEST column, SEPARATELY from the
 *    IMAGE ID column, and the two are different values; the config ID does not
 *    round-trip to a registry.
 *
 * Pilot decision (coordinator, this correction): resolve and pin a per-platform
 * registry manifest, with the target platform explicit in the approved execution
 * configuration. Establishing that a given index, manifest and local config
 * actually correspond is the RUNNER's runtime evidence to produce; this module
 * only compares declared identities and never proves what executed.
 *
 * https://docs.docker.com/reference/cli/docker/image/pull/
 * https://docs.docker.com/reference/cli/docker/manifest/
 * https://docs.docker.com/reference/cli/docker/image/ls/
 */
export type ImageIdentityKind = "registry-manifest" | "registry-index" | "local-config";

export const IMAGE_IDENTITY_KINDS: readonly ImageIdentityKind[] = Object.freeze([
  "registry-manifest",
  "registry-index",
  "local-config",
]);

/** Pilot policy: the approved job pins one platform's resolved manifest digest. */
export const PILOT_IMAGE_IDENTITY_KIND: ImageIdentityKind = "registry-manifest";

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
 * `sequence` is included explicitly. Note it is NOT needed to disambiguate a
 * revert: the snapshot manifest pre-image already contains `sessionId` and
 * `sequence`, so re-saving reverted files under a new sequence produces a
 * DIFFERENT manifest hash, and two sessions with identical files likewise do
 * not collide. Carrying `sequence` here keeps the candidate identity readable
 * and self-describing without depending on that property of the manifest hash.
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
 * Producer obligations, checked before a job is handed to the runner.
 *
 * Accepts `unknown`: a TypeScript annotation is not a runtime check, and this
 * boundary is crossed by serialized data whenever the runner runs out of
 * process. Every field is re-validated here rather than assumed. Returns every
 * problem so a caller sees the whole picture rather than the first failure.
 */
export function runnerJobProblems(value: unknown): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const bad = (code: string, detail: string): void => void problems.push({ code, detail });

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ code: "NOT_AN_OBJECT", detail: "runner job must be an object" }];
  }
  const job = value as Record<string, unknown>;

  const str = (k: string): string | null =>
    typeof job[k] === "string" ? (job[k] as string) : null;
  const projectId = str("projectId");
  const epochId = str("epochId");
  const baseCommit = str("baseCommit");
  const profileDigest = str("checkProfileDigest");
  const runnerImageDigest = str("runnerImageDigest");
  const imageIdentityKind = str("imageIdentityKind");
  const policyVersion = str("policyVersion");

  if (projectId === null || !ID.test(projectId)) {
    bad("BAD_PROJECT_ID", "projectId is not a bounded identifier");
  }
  if (epochId === null || !ID.test(epochId))
    bad("BAD_EPOCH_ID", "epochId is not a bounded identifier");
  if (baseCommit === null || !COMMIT.test(baseCommit)) {
    bad("BAD_BASE_COMMIT", "baseCommit is not a hex commit id");
  }
  // Canonical hashing refuses non-integer and unsafe numbers, so a value this
  // check accepts must also be hashable; otherwise identity fails later.
  if (!Number.isSafeInteger(job.specRevision) || (job.specRevision as number) < 0) {
    bad("BAD_SPEC_REVISION", "specRevision must be a safe integer >= 0");
  }
  if (profileDigest === null || !SHA256_HEX.test(profileDigest)) {
    bad("BAD_PROFILE_DIGEST", "checkProfileDigest must be lowercase sha-256 hex");
  }
  if (runnerImageDigest === null || !IMAGE_DIGEST_PATTERN.test(runnerImageDigest)) {
    // A mutable tag would let a different image masquerade as the approved one.
    bad(
      "MUTABLE_IMAGE_REFERENCE",
      "runnerImageDigest must match ^sha256:[a-f0-9]{64}$; a tag is not an immutable identity",
    );
  }
  if (imageIdentityKind === null || !IMAGE_IDENTITY_KINDS.includes(imageIdentityKind as never)) {
    bad(
      "UNKNOWN_IMAGE_IDENTITY_KIND",
      `imageIdentityKind must be one of ${IMAGE_IDENTITY_KINDS.join(", ")}`,
    );
  } else if (imageIdentityKind !== PILOT_IMAGE_IDENTITY_KIND) {
    // An index digest is immutable but still needs platform resolution, and a
    // local config ID does not round-trip to a registry.
    bad(
      "UNRESOLVED_IMAGE_IDENTITY",
      `pilot policy pins ${PILOT_IMAGE_IDENTITY_KIND}; ${imageIdentityKind} does not identify the bytes that will run on the approved platform`,
    );
  }

  const participants = job.participants;
  if (!Array.isArray(participants)) {
    bad("BAD_PARTICIPANTS", "participants must be an array");
    return problems;
  }
  if (participants.length === 0) {
    bad("NO_PARTICIPANTS", "a candidate must select at least one participant snapshot");
  }
  const seenSession = new Set<string>();
  const seenHash = new Set<string>();
  for (const raw of participants) {
    if (typeof raw !== "object" || raw === null) {
      bad("BAD_PARTICIPANT", "each participant must be an object");
      continue;
    }
    const p = raw as Record<string, unknown>;
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : null;
    const manifestHash = typeof p.manifestHash === "string" ? p.manifestHash : null;

    if (sessionId === null || !ID.test(sessionId)) {
      bad("BAD_SESSION_ID", `session id ${String(p.sessionId)} is not a bounded identifier`);
    } else {
      if (seenSession.has(sessionId)) {
        bad(
          "DUPLICATE_SESSION",
          `session ${sessionId} is selected more than once; exactly one snapshot per session`,
        );
      }
      seenSession.add(sessionId);
    }
    if (manifestHash === null || !SHA256_HEX.test(manifestHash)) {
      bad(
        "BAD_MANIFEST_HASH",
        `manifest hash for ${String(p.sessionId)} is not lowercase sha-256 hex`,
      );
    } else {
      // Candidate.snapshotHashes declares uniqueItems, so a repeated hash would
      // make candidateSnapshotHashes emit a list the wire schema rejects. Two
      // sessions cannot legitimately share one manifest hash anyway: the
      // manifest pre-image includes sessionId and sequence.
      if (seenHash.has(manifestHash)) {
        bad(
          "DUPLICATE_MANIFEST_HASH",
          `manifest hash ${manifestHash.slice(0, 12)} is selected for more than one session; Candidate.snapshotHashes requires unique items`,
        );
      }
      seenHash.add(manifestHash);
    }
    if (!Number.isSafeInteger(p.sequence) || (p.sequence as number) < 1) {
      bad("BAD_SEQUENCE", `sequence for ${String(p.sessionId)} must be a safe integer >= 1`);
    }
  }
  if (policyVersion !== "0.2.0") {
    bad("BAD_POLICY_VERSION", "policyVersion must be 0.2.0 for this protocol revision");
  }
  return problems;
}

/**
 * Completeness of the resolved selection, which a per-snapshot predicate cannot
 * establish on its own: checking each snapshot individually never notices that
 * one is MISSING. Call this before the runner writes anything.
 */
export function snapshotSelectionProblems(
  job: RunnerJob,
  resolved: readonly ResolvedSnapshotIdentity[],
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const expected = new Map(job.participants.map((p) => [p.sessionId, p]));
  const seen = new Set<string>();

  for (const snapshot of resolved) {
    if (seen.has(snapshot.sessionId)) {
      problems.push({
        code: "duplicate_resolved_session",
        detail: `session ${snapshot.sessionId} was resolved more than once`,
      });
    }
    seen.add(snapshot.sessionId);
    if (!expected.has(snapshot.sessionId)) {
      problems.push({
        code: "extra_snapshot",
        detail: `session ${snapshot.sessionId} is not part of this candidate`,
      });
    }
    problems.push(...snapshotAgreesWithJob(job, snapshot));
  }
  for (const sessionId of expected.keys()) {
    if (!seen.has(sessionId)) {
      problems.push({
        code: "missing_snapshot",
        detail: `session ${sessionId} is selected by the candidate but no snapshot was resolved`,
      });
    }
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
  /** The approved spec revision this overlay was captured against. */
  readonly specRevision: number;
  /**
   * The session's own intent revision at capture time. The job carries ONE
   * specRevision because every participant works against one approved
   * specification, but intent is per session: there is deliberately no
   * job-level intentRevision to compare against.
   *
   * Ownership: the SERVER compares this against that session's authoritative
   * current intent when it selects participants, and excludes or reports a
   * session whose intent moved. Neither this helper nor the runner can do it,
   * because neither holds the session's current intent. Recorded here so the
   * value travels with the snapshot and the check is not silently skipped.
   */
  readonly intentRevision: number;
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
  if (snapshot.specRevision !== job.specRevision) {
    // An overlay captured against a different approved specification is not
    // interchangeable with one captured against this job's revision.
    problems.push({
      code: "spec_revision_mismatch",
      detail: `snapshot was captured against spec revision ${String(snapshot.specRevision)}, the job verifies ${String(job.specRevision)}`,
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
