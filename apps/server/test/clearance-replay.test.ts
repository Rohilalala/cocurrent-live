import { createHash } from "node:crypto";
import { demoExecutionEvidence } from "@cocurrent/analysis";
import {
  candidateDigest,
  checkProfileDigest,
  matchFailureClearances,
  type CheckProfile,
  type RunnerJob,
} from "@cocurrent/contracts";
import { describe, expect, test } from "vitest";
import { replayClearance, type StoredAttempt } from "../src/collab/verification.js";
import { DEMO_PROFILE } from "./support/m4-fixture.js";

/**
 * `replayClearance` decides alike failures once and asks an attempt that can clear nothing only for
 * the last word. Held here to the plain reading of the same rules: every open failure against every
 * later attempt, over histories drawn at random from a fixed seed.
 */

const base = DEMO_PROFILE as unknown as CheckProfile;
const [command] = base.commands;
/** Three checks, two of them behind one criterion. */
const profile: CheckProfile = {
  ...base,
  commands: [
    { ...command!, checkId: "check.a", acceptanceIds: ["ac.one"] },
    { ...command!, checkId: "check.b", acceptanceIds: ["ac.one", "ac.two"] },
    { ...command!, checkId: "check.c", acceptanceIds: ["ac.three"] },
  ],
};
const PROFILE_DIGEST = checkProfileDigest(profile);
const CHECKS = profile.commands.map((c) => c.checkId);
const SESSIONS = ["pt.one", "pt.two", "pt.three"];
const mapped = new Map(profile.commands.map((c) => [c.checkId, [...c.acceptanceIds]]));
const hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** mulberry32: the same histories every run. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function history(seed: number): StoredAttempt[] {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const pick = <T>(of: readonly T[]) => of[Math.floor(next() * of.length)] as T;
  return Array.from({ length: 2 + Math.floor(next() * 24) }, (_, i) => {
    const present = SESSIONS.filter((_session, s) => s === 0 || chance(0.75));
    const out = chance(0.2) ? present.slice(1, 2) : [];
    const included = present.filter((s) => !out.includes(s));
    const excluded = chance(0.1) ? ["pt.gone", ...out] : out;
    const job: RunnerJob = {
      projectId: "ws.replay",
      epochId: "epoch.replay",
      baseCommit: "1".repeat(40),
      specRevision: 1,
      participants: included.map((sessionId) => ({
        sessionId,
        sequence: i + 1,
        manifestHash: hex(`${seed}.${i}.${sessionId}`),
      })),
      checkProfileDigest: PROFILE_DIGEST,
      runnerImageDigest: profile.runnerImageDigest,
      imageIdentityKind: "registry-manifest",
      policyVersion: "0.2.0",
    };
    const attemptId = `att.${String(i)}`;
    const results = chance(0.5) ? CHECKS : CHECKS.filter(() => chance(0.6));
    const failing = pick([0, 0.15, 0.6, 1]);
    const checks = results.map((checkId) => {
      const failed = chance(failing);
      return { checkId, result: failed ? "failed" : "passed", exitCode: failed ? 1 : 0 };
    });
    const status = chance(0.1)
      ? pick(["incomplete", "cancelled", "setup_required", "superseded"])
      : checks.some((c) => c.result === "failed")
        ? "failed"
        : "passed";
    return {
      attemptId,
      ordinal: i + 1,
      createdAt: new Date(0),
      job,
      status,
      recordedAt: new Date(0),
      result: chance(0.05)
        ? null
        : { candidateDigest: candidateDigest(job), attemptId, status, checks },
      projection: {
        nonCurrentReasons: chance(0.1)
          ? [{ code: pick(["EVIDENCE_REFUSED", "SOURCE_MOVED", "IDENTITY_INCONSISTENT"]) }]
          : [],
      },
      selectionDigest: null,
      included: included.map((sessionId) => ({ sessionId }) as StoredAttempt["included"][number]),
      excluded: excluded.map((sessionId) => ({ sessionId, reason: "companion_absent" as const })),
    };
  });
}

/** Every open failure against every later attempt, as the rules read. */
function plainReplay(attempts: readonly StoredAttempt[]) {
  const failures: (ReturnType<typeof replayClearance>[number] & {
    case: Parameters<typeof matchFailureClearances>[0]["cases"][number];
  })[] = [];
  for (const a of attempts) {
    const refused = (a.projection?.["nonCurrentReasons"] ?? []) as { code?: unknown }[];
    if (a.result === null || a.projection === null) continue;
    if (refused.some((r) => r.code !== "EVIDENCE_REFUSED" && r.code !== "SOURCE_MOVED")) continue;
    const excludedSessions = a.excluded.map((x) => x.sessionId);
    const result = a.result as { status: string; checks: { checkId: string; result: string }[] };
    const position = {
      specRevision: a.job.specRevision,
      sequences: Object.fromEntries(a.job.participants.map((p) => [p.sessionId, p.sequence])),
    };
    const open = failures.filter((f) => !f.cleared);
    if (open.length > 0) {
      const match = matchFailureClearances({
        evidence: demoExecutionEvidence({
          job: a.job,
          result: {
            ...result,
            status:
              excludedSessions.length > 0 && result.status === "passed"
                ? "incomplete"
                : result.status,
          },
          profile,
          excludedSessions,
        } as never),
        job: a.job,
        profile,
        ordering: { attemptId: a.attemptId, ordinal: a.ordinal, currentOrdinal: a.ordinal },
        evidencePosition: position,
        currentPosition: position,
        cases: open.map((f) => f.case),
      });
      if (match.ok) {
        for (const record of match.records) {
          const failure = open.find((f) => f.attemptId === record.findingId)!;
          failure.cleared = record.cleared;
          failure.clearedBy = record.cleared ? a.attemptId : null;
          failure.reasons = record.cleared ? [] : [...new Set(record.reasons.map((r) => r.code))];
        }
      }
    }
    const failedCheckIds = result.checks.filter((c) => c.result === "failed").map((c) => c.checkId);
    if (failedCheckIds.length === 0) continue;
    const digest = candidateDigest(a.job);
    failures.push({
      attemptId: a.attemptId,
      ordinal: a.ordinal,
      failedCheckIds,
      cleared: false,
      clearedBy: null,
      reasons: [],
      case: {
        identity: { findingId: a.attemptId, version: 1 },
        persistedVersion: 1,
        failure: {
          candidateDigest: digest,
          attemptId: a.attemptId,
          failedCheckIds,
          uncoveredAcceptanceIds: [
            ...new Set(failedCheckIds.flatMap((id) => mapped.get(id) ?? [])),
          ],
          excludedSessions,
        },
        selection: {
          candidateDigest: digest,
          attemptId: a.attemptId,
          includedSessionIds: a.included.map((c) => c.sessionId),
          excludedSessionIds: excludedSessions,
        },
      },
    });
  }
  return failures.map(({ case: _case, ...f }) => f);
}

describe("replayClearance", () => {
  test("answers as the plain replay does, over 1,000 random histories", () => {
    const seen = new Set<string>();
    let failed = 0;
    let cleared = 0;
    for (let seed = 1; seed <= 1_000; seed += 1) {
      const attempts = history(seed);
      const plain = plainReplay(attempts);
      expect(replayClearance(attempts, profile), `seed ${String(seed)}`).toEqual(plain);
      failed += plain.length;
      cleared += plain.filter((f) => f.cleared).length;
      for (const f of plain) for (const r of f.reasons) seen.add(r);
    }
    // Not vacuous: failures are both cleared and held open, for many different reasons.
    expect(cleared).toBeGreaterThan(300);
    expect(failed - cleared).toBeGreaterThan(300);
    expect(seen.size).toBeGreaterThan(6);
  }, 180_000);
});
