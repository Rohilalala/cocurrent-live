/**
 * PROPOSED golden vectors. Provisional, pending coordinator and owner review.
 *
 * The canonical text and digest below are LITERALS. They were computed
 * independently with Python's json.dumps(sort_keys=True, separators=(",",":"),
 * ensure_ascii=False) plus hashlib, then written here by hand. The tests assert
 * that the TypeScript helpers REPRODUCE these literals, and a separate parity
 * test re-derives them by spawning python3.
 *
 * That direction matters. A fixture whose expected value is produced by the same
 * helper it is testing cannot fail: it would only prove the helper agrees with
 * itself. Consumers in packages/context, packages/analysis, apps/runner and
 * packages/adapters must check against these literals, not against their own
 * encoder's output.
 */
import type { CheckProfile, RunnerJob } from "./runnerjob.js";

/** Literal SHA-256 of GOLDEN_PROFILE_TEXT. Independently computed. */
export const GOLDEN_PROFILE_DIGEST =
  "7e1e4caf62adb463ec78be2a7fef1105a654f0916a9f69d45eb1f26c45e57d49";

/* -------------------------------------------------------------------------- */
/* Candidate identity                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Discriminating pair, as requested in aditya-2's RUN-01-02 note (J2).
 *
 *   session.api -> f000...0
 *   session.ui  -> 0000...0
 *
 * docs/VERIFICATION.md orders snapshot hashes by SESSION ID, giving
 * [f000...0, 0000...0]. Sorting the bare hash strings gives the reverse. The two
 * rules coincide on most data, so a fixture that did not separate them would let
 * either implementation look correct. This one cannot.
 */
export const GOLDEN_RUNNER_JOB: RunnerJob = Object.freeze({
  projectId: "proj.pilot",
  epochId: "epoch.1",
  baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
  specRevision: 3,
  participants: Object.freeze([
    Object.freeze({ sessionId: "session.api", manifestHash: `f${"0".repeat(63)}`, sequence: 7 }),
    Object.freeze({ sessionId: "session.ui", manifestHash: "0".repeat(64), sequence: 4 }),
  ]),
  // The job references the REAL digest of GOLDEN_CHECK_PROFILE, so the approved
  // check-to-acceptance mapping derived from that profile binds to this job.
  checkProfileDigest: GOLDEN_PROFILE_DIGEST,
  runnerImageDigest: `sha256:${"b".repeat(64)}`,
  imageIdentityKind: "registry-manifest",
  policyVersion: "0.2.0",
}) satisfies RunnerJob;

/** Literal canonical pre-image of GOLDEN_RUNNER_JOB. Independently computed. */
export const GOLDEN_CANDIDATE_TEXT =
  '{"baseCommit":"460da9252808ad564384b509b48eef2218b08c5c",' +
  '"checkProfileDigest":"7e1e4caf62adb463ec78be2a7fef1105a654f0916a9f69d45eb1f26c45e57d49",' +
  '"epochId":"epoch.1","imageIdentityKind":"registry-manifest","participants":[' +
  '{"manifestHash":"f000000000000000000000000000000000000000000000000000000000000000",' +
  '"sequence":7,"sessionId":"session.api"},' +
  '{"manifestHash":"0000000000000000000000000000000000000000000000000000000000000000",' +
  '"sequence":4,"sessionId":"session.ui"}],' +
  '"policyVersion":"0.2.0","projectId":"proj.pilot",' +
  '"runnerImageDigest":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",' +
  '"specRevision":3}';

/** Literal SHA-256 of GOLDEN_CANDIDATE_TEXT. Independently computed. */
export const GOLDEN_CANDIDATE_DIGEST =
  "6411cf451572cf4a756506fc813b7ee4627f361bdddd059de2c8d23e211882b9";

/** Snapshot hashes in the session-ID order the candidate identity requires. */
export const GOLDEN_SESSION_ORDERED_HASHES: readonly string[] = Object.freeze([
  `f${"0".repeat(63)}`,
  "0".repeat(64),
]);

/** The same hashes in bare-string order, which is the WRONG rule. Kept as a control. */
export const GOLDEN_BARE_HASH_ORDER: readonly string[] = Object.freeze([
  "0".repeat(64),
  `f${"0".repeat(63)}`,
]);

/* -------------------------------------------------------------------------- */
/* Approved check profile identity                                             */
/* -------------------------------------------------------------------------- */

/**
 * `commands` and `argv` keep their authored order because they are sequences.
 * `acceptanceIds` on check.contracts is authored ["acc.zeta","acc.alpha"] and is
 * sorted before hashing, because it is set-like. The fixture therefore proves
 * both rules at once: an implementation that sorted commands, or that failed to
 * sort acceptanceIds, produces a different digest.
 */
export const GOLDEN_CHECK_PROFILE: CheckProfile = Object.freeze({
  schemaVersion: "0.2.0",
  profileId: "profile.ts.pilot",
  runnerImageDigest: `sha256:${"b".repeat(64)}`,
  fixtureDigest: "c".repeat(64),
  commands: Object.freeze([
    Object.freeze({
      checkId: "check.typecheck",
      executable: "pnpm",
      argv: Object.freeze(["typecheck"]),
      cwd: ".",
      acceptanceIds: Object.freeze(["acc.compiles"]),
    }),
    Object.freeze({
      checkId: "check.contracts",
      executable: "pnpm",
      argv: Object.freeze(["test:contracts"]),
      cwd: ".",
      // Deliberately unsorted at authoring time.
      acceptanceIds: Object.freeze(["acc.zeta", "acc.alpha"]),
    }),
  ]),
  limits: Object.freeze({
    timeoutSeconds: 120,
    memoryMiB: 2048,
    cpus: 2,
    pids: 256,
    maxLogBytes: 2097152,
    network: "none",
  }),
}) satisfies CheckProfile;

/** Literal canonical pre-image of GOLDEN_CHECK_PROFILE. Independently computed. */
export const GOLDEN_PROFILE_TEXT =
  '{"commands":[{"acceptanceIds":["acc.compiles"],"argv":["typecheck"],' +
  '"checkId":"check.typecheck","cwd":".","executable":"pnpm"},' +
  '{"acceptanceIds":["acc.alpha","acc.zeta"],"argv":["test:contracts"],' +
  '"checkId":"check.contracts","cwd":".","executable":"pnpm"}],' +
  '"fixtureDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",' +
  '"limits":{"cpus":2,"maxLogBytes":2097152,"memoryMiB":2048,"network":"none",' +
  '"pids":256,"timeoutSeconds":120},"profileId":"profile.ts.pilot",' +
  '"runnerImageDigest":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",' +
  '"schemaVersion":"0.2.0"}';

/** Check IDs the golden profile approves, in authored order. */
export const GOLDEN_APPROVED_CHECK_IDS: readonly string[] = Object.freeze([
  "check.typecheck",
  "check.contracts",
]);

/**
 * The synthetic f000.../0000... manifest hashes exist ONLY to make session-ID
 * ordering and bare-hash ordering disagree. They are ordering probes: they prove
 * nothing about real manifest admission, blob provenance, or that any snapshot
 * with those hashes could ever be captured. Admission requires the full Snapshot
 * schema, path and eligibility checks, which live elsewhere and are mandatory.
 */
export const GOLDEN_VECTOR_SCOPE =
  "ordering and identity probe only; not evidence of manifest admission or blob provenance";

/**
 * The accepted snapshot manifest digest, pinned as a literal.
 *
 * SNAPSHOT_FIXTURE.manifestHash is computed by the helper under test, so it
 * cannot detect a change in the helper itself. This literal is the independent
 * assertion; it is also the value recorded in docs/SNAPSHOTS.md.
 */
export const ACCEPTED_SNAPSHOT_MANIFEST_DIGEST =
  "67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2";
