import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  GOLDEN_APPROVED_CHECK_IDS,
  GOLDEN_BARE_HASH_ORDER,
  GOLDEN_CANDIDATE_DIGEST,
  GOLDEN_CANDIDATE_TEXT,
  GOLDEN_CHECK_PROFILE,
  GOLDEN_PROFILE_DIGEST,
  GOLDEN_PROFILE_TEXT,
  GOLDEN_RUNNER_JOB,
  GOLDEN_SESSION_ORDERED_HASHES,
} from "../src/fixtures.js";
import {
  candidateDigest,
  candidatePreImage,
  candidateSnapshotHashes,
  checkProfileDigest,
  checkProfilePreImage,
  executedImageMatchesApproved,
  orderParticipants,
  runnerJobProblems,
  snapshotAgreesWithJob,
  snapshotSelectionProblems,
} from "../src/runnerjob.js";
import type { ResolvedSnapshotIdentity, RunnerJob } from "../src/runnerjob.js";
import { checkProfileSchema } from "../src/schemas.js";

const job = GOLDEN_RUNNER_JOB;

/** Re-derive a canonical digest with Python, independently of the TS helper. */
const PY = (text: string): string =>
  execFileSync(
    "python3",
    [
      "-c",
      "import sys,hashlib;sys.stdout.write(hashlib.sha256(sys.stdin.read().encode('utf-8')).hexdigest())",
    ],
    { input: text, encoding: "utf8", timeout: 20_000 },
  );

describe("candidate identity golden vector", () => {
  it("reproduces the independently computed canonical text", () => {
    expect(candidatePreImage(job)).toBe(GOLDEN_CANDIDATE_TEXT);
  });

  it("reproduces the independently computed digest", () => {
    expect(candidateDigest(job)).toBe(GOLDEN_CANDIDATE_DIGEST);
  });

  it("agrees with Python over the literal canonical text", () => {
    expect(PY(GOLDEN_CANDIDATE_TEXT)).toBe(GOLDEN_CANDIDATE_DIGEST);
  });

  it("orders snapshot hashes by session ID, not by bare hash", () => {
    // docs/VERIFICATION.md orders by session ID. session.api -> f000...,
    // session.ui -> 0000..., so the two rules genuinely disagree here.
    expect(candidateSnapshotHashes(job)).toEqual([...GOLDEN_SESSION_ORDERED_HASHES]);
    expect(candidateSnapshotHashes(job)).not.toEqual([...GOLDEN_BARE_HASH_ORDER]);
    expect([...GOLDEN_SESSION_ORDERED_HASHES].toSorted()).toEqual([...GOLDEN_BARE_HASH_ORDER]);
  });

  it("is independent of the order participants were discovered in", () => {
    const reversed: RunnerJob = { ...job, participants: job.participants.toReversed() };
    expect(candidateDigest(reversed)).toBe(GOLDEN_CANDIDATE_DIGEST);
    expect(orderParticipants(reversed.participants).map((p) => p.sessionId)).toEqual([
      "session.api",
      "session.ui",
    ]);
  });

  it("changes when any identity input changes", () => {
    const variants: Array<[string, RunnerJob]> = [
      ["epoch", { ...job, epochId: "epoch.2" }],
      ["baseline", { ...job, baseCommit: "b".repeat(40) }],
      ["spec revision", { ...job, specRevision: 4 }],
      ["profile", { ...job, checkProfileDigest: "d".repeat(64) }],
      ["image", { ...job, runnerImageDigest: `sha256:${"e".repeat(64)}` }],
      [
        "sequence",
        {
          ...job,
          participants: [{ ...job.participants[0]!, sequence: 8 }, job.participants[1]!],
        },
      ],
    ];
    for (const [label, variant] of variants) {
      expect(candidateDigest(variant), label).not.toBe(GOLDEN_CANDIDATE_DIGEST);
    }
  });

  it("distinguishes candidates that differ only by sequence", () => {
    // Note: a revert does NOT reproduce an earlier manifest hash, because the
    // manifest pre-image already contains sessionId and sequence. Carrying
    // sequence here keeps the candidate identity self-describing.
    const laterSequence: RunnerJob = {
      ...job,
      participants: [{ ...job.participants[0]!, sequence: 9 }, job.participants[1]!],
    };
    expect(candidateDigest(laterSequence)).not.toBe(candidateDigest(job));
  });
});

describe("runner job producer obligations", () => {
  it("accepts the golden job", () => {
    expect(runnerJobProblems(job)).toEqual([]);
  });

  it("rejects duplicate session selections", () => {
    const dup: RunnerJob = {
      ...job,
      participants: [
        job.participants[0]!,
        { ...job.participants[0]!, manifestHash: "1".repeat(64) },
      ],
    };
    expect(runnerJobProblems(dup).map((p) => p.code)).toContain("DUPLICATE_SESSION");
  });

  it("rejects an empty participant selection", () => {
    expect(runnerJobProblems({ ...job, participants: [] }).map((p) => p.code)).toContain(
      "NO_PARTICIPANTS",
    );
  });

  it("rejects a mutable image tag masquerading as an identity", () => {
    for (const bad of ["node:22", "latest", "sha256:short", "b".repeat(64)]) {
      expect(
        runnerJobProblems({ ...job, runnerImageDigest: bad }).map((p) => p.code),
        bad,
      ).toContain("MUTABLE_IMAGE_REFERENCE");
    }
  });

  it("rejects inconsistent identity fields", () => {
    expect(runnerJobProblems({ ...job, baseCommit: "not-a-commit" }).map((p) => p.code)).toContain(
      "BAD_BASE_COMMIT",
    );
    expect(
      runnerJobProblems({ ...job, checkProfileDigest: "A".repeat(64) }).map((p) => p.code),
    ).toContain("BAD_PROFILE_DIGEST");
    expect(runnerJobProblems({ ...job, specRevision: -1 }).map((p) => p.code)).toContain(
      "BAD_SPEC_REVISION",
    );
    expect(runnerJobProblems({ ...job, policyVersion: "0.1.0" }).map((p) => p.code)).toContain(
      "BAD_POLICY_VERSION",
    );
  });

  it("F8: rejects an unknown or unresolved image identity kind at runtime", () => {
    // A TypeScript annotation is not a runtime check.
    expect(
      runnerJobProblems({ ...job, imageIdentityKind: "invented" }).map((p) => p.code),
    ).toContain("UNKNOWN_IMAGE_IDENTITY_KIND");
    // An index digest is immutable but still needs platform resolution.
    expect(
      runnerJobProblems({ ...job, imageIdentityKind: "registry-index" }).map((p) => p.code),
    ).toContain("UNRESOLVED_IMAGE_IDENTITY");
    expect(
      runnerJobProblems({ ...job, imageIdentityKind: "local-config" }).map((p) => p.code),
    ).toContain("UNRESOLVED_IMAGE_IDENTITY");
  });

  it("F8: rejects sequences and revisions canonical hashing would refuse", () => {
    const unsafe = {
      ...job,
      participants: [
        { ...job.participants[0]!, sequence: Number.MAX_SAFE_INTEGER + 1 },
        job.participants[1]!,
      ],
    };
    expect(runnerJobProblems(unsafe).map((p) => p.code)).toContain("BAD_SEQUENCE");
    expect(
      runnerJobProblems({ ...job, specRevision: Number.MAX_SAFE_INTEGER + 1 }).map((p) => p.code),
    ).toContain("BAD_SPEC_REVISION");
    // Anything accepted here must also be hashable, or identity fails later.
    expect(() => candidateDigest(unsafe)).toThrow();
  });

  it("F8: rejects one manifest hash shared by two sessions", () => {
    // Candidate.snapshotHashes declares uniqueItems, so this would emit a list
    // the wire schema rejects.
    const shared = {
      ...job,
      participants: [
        job.participants[0]!,
        { ...job.participants[1]!, manifestHash: job.participants[0]!.manifestHash },
      ],
    };
    expect(runnerJobProblems(shared).map((p) => p.code)).toContain("DUPLICATE_MANIFEST_HASH");
    expect(new Set(candidateSnapshotHashes(shared)).size).toBe(1);
  });

  it("F8: validates unknown input shape rather than trusting the annotation", () => {
    for (const bad of [null, 42, "job", []]) {
      expect(
        runnerJobProblems(bad).map((p) => p.code),
        JSON.stringify(bad),
      ).toContain("NOT_AN_OBJECT");
    }
    expect(runnerJobProblems({ ...job, participants: "nope" }).map((p) => p.code)).toContain(
      "BAD_PARTICIPANTS",
    );
    expect(runnerJobProblems({}).length).toBeGreaterThan(0);
  });

  it("rejects a participant sequence below one", () => {
    const bad: RunnerJob = {
      ...job,
      participants: [{ ...job.participants[0]!, sequence: 0 }, job.participants[1]!],
    };
    expect(runnerJobProblems(bad).map((p) => p.code)).toContain("BAD_SEQUENCE");
  });
});

describe("runner consumer obligations", () => {
  const resolved: ResolvedSnapshotIdentity = {
    projectId: "proj.pilot",
    sessionId: "session.api",
    epochId: "epoch.1",
    baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
    manifestHash: `f${"0".repeat(63)}`,
    sequence: 7,
    specRevision: 3,
    intentRevision: 1,
  };

  const otherResolved: ResolvedSnapshotIdentity = {
    ...resolved,
    sessionId: "session.ui",
    manifestHash: "0".repeat(64),
    sequence: 4,
  };

  it("accepts a snapshot that agrees with the job", () => {
    expect(snapshotAgreesWithJob(job, resolved)).toEqual([]);
  });

  it("refuses a snapshot declaring a different baseline than the job's B", () => {
    // The runner must never take its baseline from a participant declaration.
    expect(
      snapshotAgreesWithJob(job, { ...resolved, baseCommit: "c".repeat(40) }).map((p) => p.code),
    ).toContain("baseline_mismatch");
  });

  it("refuses cross-project and cross-epoch snapshots", () => {
    expect(
      snapshotAgreesWithJob(job, { ...resolved, projectId: "proj.other" }).map((p) => p.code),
    ).toContain("project_mismatch");
    expect(
      snapshotAgreesWithJob(job, { ...resolved, epochId: "epoch.9" }).map((p) => p.code),
    ).toContain("epoch_mismatch");
  });

  it("refuses a session that is not part of the candidate", () => {
    expect(
      snapshotAgreesWithJob(job, { ...resolved, sessionId: "session.other" }).map((p) => p.code),
    ).toContain("session_not_selected");
  });

  it("F8: refuses a snapshot captured against a different spec revision", () => {
    expect(
      snapshotAgreesWithJob(job, { ...resolved, specRevision: job.specRevision - 1 }).map(
        (p) => p.code,
      ),
    ).toContain("spec_revision_mismatch");
  });

  it("F8: proves the whole selection, which a per-snapshot check cannot", () => {
    expect(snapshotSelectionProblems(job, [resolved, otherResolved])).toEqual([]);

    // Every individual snapshot is fine; one is simply missing.
    expect(snapshotAgreesWithJob(job, resolved)).toEqual([]);
    expect(snapshotSelectionProblems(job, [resolved]).map((p) => p.code)).toContain(
      "missing_snapshot",
    );

    const extra: ResolvedSnapshotIdentity = { ...resolved, sessionId: "session.extra" };
    expect(
      snapshotSelectionProblems(job, [resolved, otherResolved, extra]).map((p) => p.code),
    ).toContain("extra_snapshot");

    expect(
      snapshotSelectionProblems(job, [resolved, resolved, otherResolved]).map((p) => p.code),
    ).toContain("duplicate_resolved_session");
  });

  it("refuses a resolved manifest or sequence that differs from the selection", () => {
    expect(
      snapshotAgreesWithJob(job, { ...resolved, manifestHash: "9".repeat(64) }).map((p) => p.code),
    ).toContain("manifest_mismatch");
    expect(snapshotAgreesWithJob(job, { ...resolved, sequence: 8 }).map((p) => p.code)).toContain(
      "sequence_mismatch",
    );
  });
});

describe("check profile identity golden vector", () => {
  it("reproduces the independently computed canonical text and digest", () => {
    expect(checkProfilePreImage(GOLDEN_CHECK_PROFILE)).toBe(GOLDEN_PROFILE_TEXT);
    expect(checkProfileDigest(GOLDEN_CHECK_PROFILE)).toBe(GOLDEN_PROFILE_DIGEST);
  });

  it("agrees with Python over the literal canonical text", () => {
    expect(PY(GOLDEN_PROFILE_TEXT)).toBe(GOLDEN_PROFILE_DIGEST);
  });

  it("preserves command and argv order, which are sequences", () => {
    const reordered = {
      ...GOLDEN_CHECK_PROFILE,
      commands: GOLDEN_CHECK_PROFILE.commands.toReversed(),
    };
    expect(checkProfileDigest(reordered)).not.toBe(GOLDEN_PROFILE_DIGEST);

    const argvSwapped = {
      ...GOLDEN_CHECK_PROFILE,
      commands: [
        { ...GOLDEN_CHECK_PROFILE.commands[0]!, argv: ["test:contracts"] },
        GOLDEN_CHECK_PROFILE.commands[1]!,
      ],
    };
    expect(checkProfileDigest(argvSwapped)).not.toBe(GOLDEN_PROFILE_DIGEST);
  });

  it("treats acceptanceIds as a set, so authoring order does not change identity", () => {
    const swapped = {
      ...GOLDEN_CHECK_PROFILE,
      commands: [
        GOLDEN_CHECK_PROFILE.commands[0]!,
        { ...GOLDEN_CHECK_PROFILE.commands[1]!, acceptanceIds: ["acc.alpha", "acc.zeta"] },
      ],
    };
    expect(checkProfileDigest(swapped)).toBe(GOLDEN_PROFILE_DIGEST);
  });

  it("changes when the image, fixture or a limit changes", () => {
    for (const variant of [
      { ...GOLDEN_CHECK_PROFILE, runnerImageDigest: `sha256:${"9".repeat(64)}` },
      { ...GOLDEN_CHECK_PROFILE, fixtureDigest: "9".repeat(64) },
      {
        ...GOLDEN_CHECK_PROFILE,
        limits: { ...GOLDEN_CHECK_PROFILE.limits, timeoutSeconds: 60 },
      },
    ]) {
      expect(checkProfileDigest(variant)).not.toBe(GOLDEN_PROFILE_DIGEST);
    }
  });

  it("names the checks the profile approves, in authored order", () => {
    expect(GOLDEN_CHECK_PROFILE.commands.map((c) => c.checkId)).toEqual([
      ...GOLDEN_APPROVED_CHECK_IDS,
    ]);
  });

  it("the golden profile still satisfies the published check-profile schema", () => {
    // Guards against the fixture drifting away from specs/check-profile.schema.json.
    const required = (checkProfileSchema as { required: string[] }).required;
    for (const key of required) expect(Object.keys(GOLDEN_CHECK_PROFILE)).toContain(key);
  });
});

describe("executed image must be the approved resolved image", () => {
  const approvedDigest = `sha256:${"b".repeat(64)}`;

  it("accepts an exact match", () => {
    expect(executedImageMatchesApproved(approvedDigest, approvedDigest)).toEqual([]);
  });

  it("rejects a different image", () => {
    expect(
      executedImageMatchesApproved(approvedDigest, `sha256:${"c".repeat(64)}`).map((p) => p.code),
    ).toEqual(["IMAGE_MISMATCH"]);
  });

  it("rejects a tag on either side rather than treating it as an identity", () => {
    expect(executedImageMatchesApproved("node:22", approvedDigest).map((p) => p.code)).toEqual([
      "MUTABLE_IMAGE_REFERENCE",
    ]);
    expect(executedImageMatchesApproved(approvedDigest, "node:22").map((p) => p.code)).toEqual([
      "MUTABLE_IMAGE_REFERENCE",
    ]);
  });
});
