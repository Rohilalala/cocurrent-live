import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { signManifest } from "@cocurrent/contracts";
import { createDemoRuntime, type DemoRunnerResult, type DemoRuntime } from "../src/demo-runtime.js";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";

/**
 * The demo path against a REAL PostgreSQL database: admitted snapshots produce a
 * candidate, a candidate is dispatched and run, and the stored result gates
 * status.
 *
 * The RUNNER is a fake here, and that is the only thing faked. Per the demo
 * dispatch, callback fakes are acceptable in unit/integration tests and are
 * never the final demonstration: the real runDemoCandidate is injected at
 * launch, and its absence is SETUP_REQUIRED rather than a stub success.
 */
const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const PROJECT = "proj.demo";
const EPOCH = "epoch.demo";
const BASE = "460da9252808ad564384b509b48eef2218b08c5c";
const SPEC = 1;
const BINDINGS = [
  { sessionId: "session.api", taskId: "task.api" },
  { sessionId: "session.ui", taskId: "task.ui" },
];

const APPROVED = {
  graph: { schemaVersion: "0.2.0" },
  approvedRef: { projectId: PROJECT, specRevision: SPEC },
  profile: { profileId: "profile.demo" },
  checkProfileDigest: "c".repeat(64),
  runnerImageDigest: `sha256:${"b".repeat(64)}`,
  imageIdentityKind: "registry-manifest" as const,
  policyVersion: "0.2.0",
};

describe("integration prerequisites", () => {
  it("has a dedicated test database configured", () => {
    expect(
      DATABASE_URL,
      "COCURRENT_TEST_DATABASE_URL is not set; this gate did not run against a database",
    ).not.toBe("");
  });
});

describe.runIf(DATABASE_URL !== "")("demo runtime end to end", () => {
  let pool: Pool;
  let blobsDir: string;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    blobsDir = mkdtempSync(join(tmpdir(), "cocurrent-demo-blobs-"));
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE attempt_results, session_snapshots, pending_dispatches, runner_jobs, project_attempt_cursor, attempts, projects CASCADE",
    );
    await pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1,$2,$3)", [
      PROJECT,
      "Demo",
      "lead.one",
    ]);
  });

  /** Stage real bytes and return the manifest file entry describing them. */
  function stageBlob(path: string, content: string): Record<string, unknown> {
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(join(blobsDir, sha256), content, "utf8");
    return {
      path,
      operation: "upsert",
      sha256,
      size: Buffer.byteLength(content, "utf8"),
      mode: "100644",
    };
  }

  function manifestFor(
    sessionId: string,
    sequence: number,
    content: string,
  ): Record<string, unknown> {
    return signManifest({
      protocolVersion: "0.2.0",
      projectId: PROJECT,
      sessionId,
      epochId: EPOCH,
      baseCommit: BASE,
      sequence,
      specRevision: SPEC,
      intentRevision: 1,
      files: [stageBlob("src/email.ts", content)],
    } as never) as unknown as Record<string, unknown>;
  }

  function makeRuntime(
    runner?: (input: { attemptId: string; job: unknown }) => Promise<DemoRunnerResult>,
  ): DemoRuntime {
    return createDemoRuntime({
      pool,
      projectId: PROJECT,
      epochId: EPOCH,
      baseCommit: BASE,
      specRevision: SPEC,
      bindings: BINDINGS,
      approved: APPROVED,
      ...(runner === undefined ? {} : { runDemoCandidate: runner as never }),
    });
  }

  async function admitBoth(runtime: DemoRuntime, seq: number, content: string): Promise<void> {
    for (const b of BINDINGS) {
      const result = await runtime.ingestSnapshot({
        manifest: manifestFor(b.sessionId, seq, content),
        blobsDir,
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  }

  /* ---------------------------------------------------------------------- */

  describe("snapshot admission", () => {
    it("requires both designated participants before a candidate exists", async () => {
      const runtime = makeRuntime();
      const one = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 1, "v1"),
        blobsDir,
      });
      expect(one.ok).toBe(true);

      const prepared = await runtime.prepareCurrent();
      expect(prepared.ok).toBe(false);
      if (prepared.ok) return;
      expect(prepared.problems.map((p) => p.code)).toEqual(["PARTICIPANTS_INCOMPLETE"]);
    });

    it("refuses a manifest whose staged bytes do not match", async () => {
      const runtime = makeRuntime();
      const manifest = manifestFor("session.api", 1, "v1") as { files: Record<string, unknown>[] };
      // Point the entry at a digest nothing was staged under.
      manifest.files[0]!["sha256"] = "9".repeat(64);
      const result = await runtime.ingestSnapshot({ manifest: manifest as never, blobsDir });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      // The re-derived manifest hash changes too, which is itself a refusal.
      expect(result.problems.length).toBeGreaterThan(0);
    });

    it("refuses a non-monotonic sequence and a duplicate manifest", async () => {
      const runtime = makeRuntime();
      await runtime.ingestSnapshot({ manifest: manifestFor("session.api", 2, "v1"), blobsDir });

      const backwards = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 1, "v1"),
        blobsDir,
      });
      expect(backwards.ok).toBe(false);
      if (!backwards.ok) {
        expect(backwards.problems.map((p) => p.code)).toContain("SEQUENCE_STALE");
      }

      // Re-capturing IDENTICAL content at a higher sequence is admitted, and
      // that is correct: `sequence` is inside the manifest pre-image, so the same
      // files at a new sequence are a different manifest hash. The
      // (project, session, manifest_hash) unique index therefore cannot fire
      // through this path at all — the monotonic check shadows it — and it stays
      // as a database-level guard for any future path that does not go through
      // ingestSnapshot. Asserting SNAPSHOT_ALREADY_ADMITTED here would have been
      // asserting something unreachable.
      const sameContent = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 3, "v1"),
        blobsDir,
      });
      expect(sameContent.ok).toBe(true);
      const admitted = await pool.query<{ n: string }>(
        "SELECT count(DISTINCT manifest_hash)::text AS n FROM session_snapshots WHERE session_id = $1",
        ["session.api"],
      );
      expect(admitted.rows[0]?.n).toBe("2");
    });

    it("refuses a foreign session, epoch and baseline", async () => {
      const runtime = makeRuntime();
      for (const [field, value, code] of [
        ["sessionId", "session.other", "SESSION_NOT_BOUND"],
        ["epochId", "epoch.other", "EPOCH_MISMATCH"],
        ["baseCommit", "0".repeat(40), "BASELINE_MISMATCH"],
        ["projectId", "proj.other", "PROJECT_MISMATCH"],
      ] as const) {
        const manifest = manifestFor("session.api", 1, "v1") as Record<string, unknown>;
        manifest[field] = value;
        const result = await runtime.ingestSnapshot({ manifest, blobsDir });
        expect(result.ok, field).toBe(false);
        if (!result.ok) expect(result.problems.map((p) => p.code)).toContain(code);
      }
    });

    it("hands out server-owned monotonic sequences", async () => {
      const runtime = makeRuntime();
      expect(await runtime.nextSequence("session.api")).toBe(1);
      await runtime.ingestSnapshot({ manifest: manifestFor("session.api", 1, "v1"), blobsDir });
      expect(await runtime.nextSequence("session.api")).toBe(2);
      expect(await runtime.nextSequence("session.ui")).toBe(1);
    });

    /**
     * D3 (PLAN §2.3): the (session, sequence) identity is looked up BEFORE ordering, so a
     * retry after a lost acknowledgement gets its prior outcome instead of a refusal.
     */
    it("D3: exact retry replays, same sequence with another manifest conflicts, gaps are fine, lower unseen is stale", async () => {
      const runtime = makeRuntime();
      const emitted: unknown[] = [];
      runtime.events.on("snapshot", (e) => emitted.push(e));
      const first = manifestFor("session.api", 1, "v1");
      const admitted = await runtime.ingestSnapshot({ manifest: first, blobsDir });
      expect(admitted).toMatchObject({ ok: true, sequence: 1 });
      if (!admitted.ok) return;

      const retry = await runtime.ingestSnapshot({ manifest: structuredClone(first), blobsDir });
      expect(retry).toEqual({
        ok: true,
        sequence: 1,
        manifestHash: admitted.manifestHash,
        replayed: true,
      });

      const changed = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 1, "v2"),
        blobsDir,
      });
      expect(changed.ok ? [] : changed.problems.map((p) => p.code)).toEqual(["SEQUENCE_CONFLICT"]);

      const gap = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 3, "v3"),
        blobsDir,
      });
      expect(gap).toMatchObject({ ok: true, sequence: 3, replayed: false });

      const lower = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 2, "v2"),
        blobsDir,
      });
      expect(lower.ok ? [] : lower.problems.map((p) => p.code)).toEqual(["SEQUENCE_STALE"]);

      const rows = await pool.query<{ sequence: string }>(
        "SELECT sequence::text FROM session_snapshots WHERE session_id = $1 ORDER BY sequence",
        ["session.api"],
      );
      expect(rows.rows.map((r) => r.sequence)).toEqual(["1", "3"]);
      // One admission event per admitted snapshot; the replay emitted nothing.
      expect(emitted).toHaveLength(2);
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("execution", () => {
    it("refuses to execute with SETUP_REQUIRED when no runner is wired", async () => {
      const runtime = makeRuntime();
      await admitBoth(runtime, 1, "v1");
      expect((await runtime.prepareCurrent()).ok).toBe(true);

      const run = await runtime.runCurrent();
      expect(run.ok).toBe(false);
      if (run.ok) return;
      // No stub success anywhere.
      expect(run.problems.map((p) => p.code)).toEqual(["SETUP_REQUIRED"]);
    });

    /**
     * The demo transition: a failing candidate, then new source, then a pass.
     */
    it("goes fail -> new snapshot -> pass, and the pass is current", async () => {
      const outcomes = new Map<string, "passed" | "failed">();
      const runtime = makeRuntime(async ({ attemptId, job }) => ({
        candidateDigest: (job as { participants: unknown }) && (await digestOf(runtime)),
        attemptId,
        status: outcomes.get(attemptId) ?? "failed",
        checks: [
          {
            checkId: "check.email",
            result: (outcomes.get(attemptId) ?? "failed") === "passed" ? "passed" : "failed",
            exitCode: (outcomes.get(attemptId) ?? "failed") === "passed" ? 0 : 1,
          },
        ],
      }));

      // 1. Source v1 fails.
      await admitBoth(runtime, 1, "broken");
      const first = await runtime.prepareCurrent();
      if (!first.ok) throw new Error("prepare failed");
      outcomes.set(first.attemptId, "failed");
      const firstRun = await runtime.runCurrent();
      expect(firstRun.ok && firstRun.status).toBe("failed");

      let status = await runtime.readStatus("session.api");
      if (!status.ok) throw new Error("status failed");
      expect(status.status["state"]).toBe("current");
      expect((status.status["attempt"] as { attemptId: string }).attemptId).toBe(first.attemptId);

      // 2. New source immediately makes that verification stale.
      await admitBoth(runtime, 2, "fixed");
      status = await runtime.readStatus("session.api");
      if (!status.ok) throw new Error("status failed");
      expect(status.status["stale"]).toBe(true);

      // 3. A new candidate for the new source passes, and supersedes.
      const second = await runtime.prepareCurrent();
      if (!second.ok) throw new Error("prepare failed");
      expect(second.attemptId).not.toBe(first.attemptId);
      expect(second.ordinal).toBe(first.ordinal + 1);
      outcomes.set(second.attemptId, "passed");
      const secondRun = await runtime.runCurrent();
      expect(secondRun.ok && secondRun.status).toBe("passed");

      status = await runtime.readStatus("session.api");
      if (!status.ok) throw new Error("status failed");
      expect(status.status["state"]).toBe("current");
      expect(status.status["stale"]).toBe(false);
      expect((status.status["attempt"] as { attemptId: string }).attemptId).toBe(second.attemptId);
      // The earlier failure is retained historically, not erased.
      expect((status.status["historical"] as unknown[]).length).toBe(1);
    });

    /**
     * A deliberately delayed result for a superseded attempt must be stored
     * historically and must never present as current.
     */
    it("stores a delayed stale result historically and never as current", async () => {
      const runtime = makeRuntime();

      await admitBoth(runtime, 1, "broken");
      const first = await runtime.prepareCurrent();
      if (!first.ok) throw new Error("prepare failed");
      const firstDigest = await digestOf(runtime);

      // New source supersedes before the first result ever arrives.
      await admitBoth(runtime, 2, "fixed");
      const second = await runtime.prepareCurrent();
      if (!second.ok) throw new Error("prepare failed");
      const secondDigest = await digestOf(runtime);

      // The current attempt passes.
      const pass = await runtime.recordResult({
        candidateDigest: secondDigest,
        attemptId: second.attemptId,
        status: "passed",
        checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
      });
      expect(pass.ok && pass.historical).toBe(false);

      // NOW the stale runner finally reports a failure for the old attempt.
      const late = await runtime.recordResult({
        candidateDigest: firstDigest,
        attemptId: first.attemptId,
        status: "failed",
        checks: [{ checkId: "check.email", result: "failed", exitCode: 1 }],
      });
      expect(late.ok).toBe(true);
      if (late.ok) expect(late.historical).toBe(true);

      // Current status is still the pass.
      const status = await runtime.readStatus();
      if (!status.ok) throw new Error("status failed");
      expect((status.status["attempt"] as { attemptId: string }).attemptId).toBe(second.attemptId);
      expect((status.status["result"] as { status: string }).status).toBe("passed");
      expect(status.status["state"]).toBe("current");
      // And the late failure is visible historically.
      expect(status.status["historical"]).toEqual([
        expect.objectContaining({ attemptId: first.attemptId, status: "failed" }),
      ]);
    });

    it("refuses a result whose candidate does not match its attempt", async () => {
      const runtime = makeRuntime();
      await admitBoth(runtime, 1, "v1");
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");

      const bad = await runtime.recordResult({
        candidateDigest: "f".repeat(64),
        attemptId: prepared.attemptId,
        status: "passed",
        checks: [],
      });
      expect(bad.ok).toBe(false);
      if (bad.ok) return;
      expect(bad.problems.map((p) => p.code)).toEqual(["RESULT_CANDIDATE_MISMATCH"]);
    });

    it("replays preparation for unchanged source instead of allocating", async () => {
      const runtime = makeRuntime();
      await admitBoth(runtime, 1, "v1");
      const first = await runtime.prepareCurrent();
      const again = await runtime.prepareCurrent();
      if (!first.ok || !again.ok) throw new Error("prepare failed");
      expect(again.replayed).toBe(true);
      expect(again.attemptId).toBe(first.attemptId);
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("context", () => {
    it("refuses with CAPABILITY_MISSING rather than inventing context", async () => {
      const runtime = makeRuntime();
      const result = await runtime.readContext("session.api", "task.api");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems.map((p) => p.code)).toEqual(["CAPABILITY_MISSING"]);
    });

    it("refuses an unbound session or task", async () => {
      const runtime = createDemoRuntime({
        pool,
        projectId: PROJECT,
        epochId: EPOCH,
        baseCommit: BASE,
        specRevision: SPEC,
        bindings: BINDINGS,
        approved: APPROVED,
        // Envelope shape, per C1's integration alignment: the bridge returns
        // { ok, taskId, bundle }, and only the bundle is published.
        resolveDemoContext: async () => ({
          ok: true,
          taskId: "task.api",
          bundle: {
            renderedContext: "from the real helper",
            revision: SPEC,
            bundleHash: "a".repeat(64),
            blocked: false,
            blockedReasons: [],
            mandatoryIds: ["req.email"],
            includedIds: ["req.email"],
            deferredIds: [],
            prerequisiteTaskIds: [],
          },
        }),
        getContextEligibility: () => ({
          expectedSpecRevision: SPEC,
          expectedIntentRevision: 1,
          currentIntentRevision: 1,
          satisfiedPrerequisiteTaskIds: [],
          ambiguousTaskIds: [],
          scopeEligibility: "granted" as const,
          scopeConflicts: [],
          verificationSetupComplete: true,
        }),
      } as never);
      const wrongSession = await runtime.readContext("session.other", "task.api");
      expect(wrongSession.ok).toBe(false);
      const wrongTask = await runtime.readContext("session.api", "task.ui");
      expect(wrongTask.ok).toBe(false);

      const good = await runtime.readContext("session.api", "task.api");
      expect(good.ok).toBe(true);
      if (good.ok) {
        // Flat payload, per the current contract.
        expect(good.context["renderedContext"]).toBe("from the real helper");
        expect(good.context["bundle"]).toBeUndefined();
      }
    });
  });
});

/** The candidate digest for the runtime's current selection. */
async function digestOf(runtime: DemoRuntime): Promise<string> {
  const built = await runtime.buildJob();
  if (!built.ok) throw new Error("no job");
  const { candidateDigest } = await import("@cocurrent/contracts");
  return candidateDigest(built.job);
}
