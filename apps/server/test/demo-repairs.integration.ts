import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, lstatSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { signManifest } from "@cocurrent/contracts";
import type { RunnerJob } from "@cocurrent/contracts";
import { createDemoRuntime, type DemoRunnerResult, type DemoRuntime } from "../src/demo-runtime.js";
import { issueDemoToken, startDemoServer } from "../src/demo-server.js";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";

/**
 * Regressions for the four orchestration failures C1 reproduced against the
 * merged source, plus the two demo requirements.
 *
 * The runner here is a labelled TEST DOUBLE and is never execution evidence; the
 * real runDemoCandidate is injected at launch and its absence stays a refusal.
 */
const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const PROJECT = "proj.repair";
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
    expect(DATABASE_URL, "COCURRENT_TEST_DATABASE_URL is not set").not.toBe("");
  });
});

describe.runIf(DATABASE_URL !== "")("demo orchestration repairs", () => {
  let pool: Pool;
  let blobsDir: string;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    blobsDir = mkdtempSync(join(tmpdir(), "cocurrent-repair-blobs-"));
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE attempt_results, session_snapshots, pending_dispatches, runner_jobs, project_attempt_cursor, attempts, projects CASCADE",
    );
    await pool.query("INSERT INTO projects (id,name,lead_member_id) VALUES ($1,$2,$3)", [
      PROJECT,
      "Repair",
      "lead.one",
    ]);
  });

  function stage(content: string): Record<string, unknown> {
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(join(blobsDir, sha256), content, "utf8");
    return {
      path: "src/email.ts",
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
      files: [stage(content)],
    } as never) as unknown as Record<string, unknown>;
  }

  interface RunnerCall {
    attemptId: string;
    sequences: number[];
    contents: string[];
  }

  function makeRuntime(options: {
    calls?: RunnerCall[];
    status?: (attemptId: string) => string;
    delayMs?: number;
    projector?: (input: Record<string, unknown>) => Record<string, unknown>;
    maxActive?: { peak: number };
  }): DemoRuntime {
    let active = 0;
    return createDemoRuntime({
      pool,
      projectId: PROJECT,
      epochId: EPOCH,
      baseCommit: BASE,
      specRevision: SPEC,
      bindings: BINDINGS,
      approved: APPROVED,
      runDemoCandidate: async ({ job, attemptId, snapshots }) => {
        active += 1;
        if (options.maxActive !== undefined) {
          options.maxActive.peak = Math.max(options.maxActive.peak, active);
        }
        try {
          if (options.delayMs !== undefined) {
            await new Promise((r) => setTimeout(r, options.delayMs));
          }
          options.calls?.push({
            attemptId,
            sequences: snapshots.map((s) => Number((s.manifest as { sequence: number }).sequence)),
            contents: snapshots.map((s) =>
              String(((s.manifest as { files: { sha256: string }[] }).files[0] ?? {}).sha256),
            ),
          });
          const status = options.status?.(attemptId) ?? "passed";
          return {
            candidateDigest: (job as RunnerJob) && candidateOf(job as RunnerJob),
            attemptId,
            status,
            checks: [
              {
                checkId: "check.email",
                result: status === "passed" ? "passed" : "failed",
                exitCode: status === "passed" ? 0 : 1,
              },
            ],
          } satisfies DemoRunnerResult;
        } finally {
          active -= 1;
        }
      },
      ...(options.projector === undefined ? {} : { projectDemoStatus: options.projector as never }),
    });
  }

  async function admitBoth(runtime: DemoRuntime, seq: number, content: string): Promise<void> {
    for (const b of BINDINGS) {
      const r = await runtime.ingestSnapshot({
        manifest: manifestFor(b.sessionId, seq, content),
        blobsDir,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
  }

  /* ====================================================================== */

  describe("1. one worker, terminal attempts are not rerun", () => {
    it("three concurrent callers plus a repeat invoke the runner ONCE", async () => {
      const calls: RunnerCall[] = [];
      const peak = { peak: 0 };
      const runtime = makeRuntime({ calls, delayMs: 60, maxActive: peak });
      await admitBoth(runtime, 1, "v1");
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");

      // Three waiters around one deferred first run.
      const results = await Promise.all([
        runtime.runCurrent(),
        runtime.runCurrent(),
        runtime.runCurrent(),
      ]);
      // Then one sequential repeat after the terminal result exists.
      const repeat = await runtime.runCurrent();

      for (const r of [...results, repeat]) expect(r.ok).toBe(true);
      // BEFORE this repair: calls=4, peak=2. Now:
      expect(peak.peak).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.attemptId).toBe(prepared.attemptId);

      const stored = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM attempt_results",
      );
      expect(stored.rows[0]?.n).toBe("1");
    });

    it("runs the newest pending candidate, not every obsolete intermediate", async () => {
      const calls: RunnerCall[] = [];
      const runtime = makeRuntime({ calls });
      await admitBoth(runtime, 1, "v1");
      const first = await runtime.prepareCurrent();
      await admitBoth(runtime, 2, "v2");
      const second = await runtime.prepareCurrent();
      if (!first.ok || !second.ok) throw new Error("prepare failed");

      await runtime.runCurrent();
      // Only the newest candidate ran; the superseded one was never executed.
      expect(calls.map((c) => c.attemptId)).toEqual([second.attemptId]);
    });
  });

  /* ====================================================================== */

  describe("2. the runner receives the DISPATCHED snapshots", () => {
    it("does not pair newer bytes with an older job", async () => {
      const calls: RunnerCall[] = [];
      const runtime = makeRuntime({ calls });
      await admitBoth(runtime, 1, "v1");
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");

      // A save lands for one session only, AFTER the job was prepared.
      const bump = await runtime.ingestSnapshot({
        manifest: manifestFor("session.api", 2, "v2"),
        blobsDir,
      });
      expect(bump.ok).toBe(true);

      await runtime.runCurrent();

      // BEFORE this repair the runner saw sequence 2 bytes under the sequence 1
      // job. Every snapshot handed over must be the dispatched one.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.sequences.toSorted()).toEqual([1, 1]);
    });

    it("refuses to execute when a dispatched input is unavailable", async () => {
      const runtime = makeRuntime({});
      await admitBoth(runtime, 1, "v1");
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");

      // Remove one dispatched row: the job can no longer be honoured.
      await pool.query("DELETE FROM session_snapshots WHERE session_id = $1 AND sequence = 1", [
        "session.ui",
      ]);
      const run = await runtime.runCurrent();
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.problems.map((p) => p.code)).toContain("DISPATCHED_SNAPSHOT_UNAVAILABLE");
    });

    it("refuses when the stored manifest no longer matches the dispatched hash", async () => {
      const runtime = makeRuntime({});
      await admitBoth(runtime, 1, "v1");
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");
      await pool.query(
        "UPDATE session_snapshots SET manifest_hash = $1 WHERE session_id = $2 AND sequence = 1",
        ["9".repeat(64), "session.api"],
      );
      const run = await runtime.runCurrent();
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.problems.map((p) => p.code)).toContain("DISPATCHED_SNAPSHOT_MISMATCH");
    });

    it("survives a rapid save race during preparation", async () => {
      const calls: RunnerCall[] = [];
      const runtime = makeRuntime({ calls });
      await admitBoth(runtime, 1, "v1");
      // Saves land while candidates are being prepared, repeatedly.
      for (let seq = 2; seq <= 4; seq += 1) {
        void runtime.prepareCurrent();
        await admitBoth(runtime, seq, `v${String(seq)}`);
      }
      const last = await runtime.prepareCurrent();
      if (!last.ok) throw new Error("prepare failed");
      await runtime.runCurrent();

      // Whatever ran, its snapshots were its OWN job's snapshots.
      expect(calls).toHaveLength(1);
      const seqs = calls[0]!.sequences;
      expect(seqs[0]).toBe(seqs[1]);
    });
  });

  /* ====================================================================== */

  describe("3. the projector sees the result's own position and the real current identity", () => {
    it("passes the dispatched source position and the current attempt", async () => {
      const seen: Record<string, unknown>[] = [];
      const runtime = makeRuntime({
        projector: (input) => {
          seen.push(input);
          return { affectedIds: ["req.export"], current: true };
        },
        status: () => "failed",
      });

      await admitBoth(runtime, 1, "v1");
      const oldAttempt = await runtime.prepareCurrent();
      if (!oldAttempt.ok) throw new Error("prepare failed");

      // A save lands, then a replacement attempt is prepared, and only THEN the
      // old attempt finishes.
      await admitBoth(runtime, 2, "v2");
      const newAttempt = await runtime.prepareCurrent();
      if (!newAttempt.ok) throw new Error("prepare failed");

      const stored = await runtime.recordResult({
        candidateDigest: (await digestOfAttempt(pool, oldAttempt.attemptId))!,
        attemptId: oldAttempt.attemptId,
        status: "failed",
        checks: [{ checkId: "check.email", result: "failed", exitCode: 1 }],
      });
      expect(stored.ok && stored.historical).toBe(true);

      expect(seen).toHaveLength(1);
      const input = seen[0]!;
      // BEFORE: sourcePosition was api=2 and currentIdentity was the OLD attempt.
      expect((input["sourcePosition"] as { sequences: Record<string, number> }).sequences).toEqual({
        "session.api": 1,
        "session.ui": 1,
      });
      const identity = input["currentIdentity"] as Record<string, unknown>;
      expect(identity["attemptId"]).toBe(newAttempt.attemptId);
      expect(identity["ordinal"]).toBe(newAttempt.ordinal);
      expect(
        (identity["sourcePosition"] as { sequences: Record<string, number> }).sequences,
      ).toEqual({ "session.api": 2, "session.ui": 2 });
    });

    it("marks a result historical after a save alone, before any replacement attempt", async () => {
      const runtime = makeRuntime({});
      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");

      await admitBoth(runtime, 2, "v2"); // no new attempt prepared

      const stored = await runtime.recordResult({
        candidateDigest: (await digestOfAttempt(pool, attempt.attemptId))!,
        attemptId: attempt.attemptId,
        status: "passed",
        checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
      });
      // Still the current ATTEMPT, but its source is superseded.
      expect(stored.ok && stored.historical).toBe(true);
    });

    it("does not expose a stale projection as the current one", async () => {
      const runtime = makeRuntime({ projector: () => ({ current: true, affectedIds: ["x"] }) });
      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");
      await runtime.runCurrent();

      let status = await runtime.readStatus();
      if (!status.ok) throw new Error("status failed");
      expect(status.status["projection"]).not.toBeNull();

      await admitBoth(runtime, 2, "v2");
      status = await runtime.readStatus();
      if (!status.ok) throw new Error("status failed");
      expect(status.status["stale"]).toBe(true);
      expect(status.status["projection"]).toBeNull();
      expect(status.status["supersededProjection"]).not.toBeNull();
    });

    it("passes currentIdentity null when nothing is current", async () => {
      const seen: Record<string, unknown>[] = [];
      const runtime = makeRuntime({ projector: (i) => (seen.push(i), {}) });
      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");
      // Consume the pending row: nothing is current any more.
      await pool.query("DELETE FROM pending_dispatches");
      await runtime.recordResult({
        candidateDigest: (await digestOfAttempt(pool, attempt.attemptId))!,
        attemptId: attempt.attemptId,
        status: "passed",
        checks: [],
      });
      expect(seen[0]?.["currentIdentity"]).toBeNull();
    });
  });

  /* ====================================================================== */

  describe("4. one authoritative result per attempt", () => {
    it("refuses a contradictory second result and emits no misleading event", async () => {
      const events: Record<string, unknown>[] = [];
      const runtime = makeRuntime({});
      runtime.events.on("result", (e) => events.push(e as Record<string, unknown>));

      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");
      const digest = (await digestOfAttempt(pool, attempt.attemptId))!;

      const fail = await runtime.recordResult({
        candidateDigest: digest,
        attemptId: attempt.attemptId,
        status: "failed",
        checks: [{ checkId: "check.email", result: "failed", exitCode: 1 }],
      });
      expect(fail.ok && fail.status).toBe("failed");

      const contradiction = await runtime.recordResult({
        candidateDigest: digest,
        attemptId: attempt.attemptId,
        status: "passed",
        checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
      });
      // BEFORE: ok:true plus a passing event, while the stored row stayed failed.
      expect(contradiction.ok).toBe(false);
      if (!contradiction.ok) {
        expect(contradiction.problems.map((p) => p.code)).toEqual(["RESULT_ALREADY_RECORDED"]);
      }

      expect(events).toHaveLength(1);
      expect(events[0]?.["status"]).toBe("failed");
      const row = await pool.query<{ status: string }>(
        "SELECT status FROM attempt_results WHERE attempt_id = $1",
        [attempt.attemptId],
      );
      expect(row.rows[0]?.status).toBe("failed");
    });

    it("treats an exact replay as idempotent without a second event", async () => {
      const events: unknown[] = [];
      const runtime = makeRuntime({});
      runtime.events.on("result", (e) => events.push(e));
      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");
      const payload = {
        candidateDigest: (await digestOfAttempt(pool, attempt.attemptId))!,
        attemptId: attempt.attemptId,
        status: "passed",
        checks: [{ checkId: "check.email", result: "passed" as const, exitCode: 0 }],
      };
      const first = await runtime.recordResult(payload);
      const again = await runtime.recordResult(payload);
      expect(first.ok && first.replayed).toBe(false);
      expect(again.ok && again.replayed).toBe(true);
      expect(events).toHaveLength(1);
    });
  });

  /* ====================================================================== */

  describe("5. the result feed carries enough to display", () => {
    it("emits candidateDigest, checks and the projection's affected IDs", async () => {
      const events: Record<string, unknown>[] = [];
      const runtime = makeRuntime({
        projector: () => ({ affectedIds: ["req.export", "ctr.export", "check.email"] }),
      });
      runtime.events.on("result", (e) => events.push(e as Record<string, unknown>));
      await admitBoth(runtime, 1, "v1");
      const attempt = await runtime.prepareCurrent();
      if (!attempt.ok) throw new Error("prepare failed");
      await runtime.runCurrent();

      expect(events).toHaveLength(1);
      const e = events[0]!;
      expect(e["attemptId"]).toBe(attempt.attemptId);
      expect(String(e["candidateDigest"])).toMatch(/^[a-f0-9]{64}$/);
      expect(e["checks"]).toEqual([{ checkId: "check.email", result: "passed", exitCode: 0 }]);
      expect(e["affectedIds"]).toEqual(["check.email", "ctr.export", "req.export"]);
      expect(e["sourcePosition"]).toEqual({
        specRevision: SPEC,
        sequences: { "session.api": 1, "session.ui": 1 },
      });
      expect(e["historical"]).toBe(false);
    });

    it("delivers several events over one real HTTP SSE connection and cleans up", async () => {
      const runtime = makeRuntime({});
      const tokenFile = join(mkdtempSync(join(tmpdir(), "cocurrent-sse-")), "token");
      const started = await startDemoServer({ runtime, tokenFile, port: 4331 });
      const token = (await import("node:fs")).readFileSync(tokenFile, "utf8").trim();
      try {
        const controller = new AbortController();
        const response = await fetch(`${started.url}/demo/events`, {
          headers: { authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        const seen: string[] = [];
        const pump = (async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              for (const line of decoder.decode(value).split("\n")) {
                if (line.startsWith("event: ")) seen.push(line.slice(7).trim());
              }
            }
          } catch {
            /* aborted */
          }
        })();

        await admitBoth(runtime, 1, "v1");
        await runtime.prepareCurrent();
        await runtime.runCurrent();
        await new Promise((r) => setTimeout(r, 250));

        expect(seen).toContain("snapshot");
        expect(seen).toContain("candidate");
        expect(seen).toContain("result");
        // One connection carried all of them.
        expect(seen.filter((s) => s === "snapshot").length).toBeGreaterThanOrEqual(2);

        controller.abort();
        await pump;
        await new Promise((r) => setTimeout(r, 100));
        // Listeners are released on disconnect rather than accumulating.
        expect(runtime.events.listenerCount("result")).toBe(0);
        expect(runtime.events.listenerCount("snapshot")).toBe(0);
      } finally {
        await started.app.close();
      }
    });
  });

  /* ====================================================================== */

  describe("6. loopback and credential hardening", () => {
    it("refuses a host override", async () => {
      const runtime = makeRuntime({});
      const tokenFile = join(mkdtempSync(join(tmpdir(), "cocurrent-host-")), "token");
      await expect(
        startDemoServer({ runtime, tokenFile, host: "0.0.0.0", port: 4332 }),
      ).rejects.toThrow(/127\.0\.0\.1 only/);
    });

    it("refuses an invalid port", async () => {
      const runtime = makeRuntime({});
      const tokenFile = join(mkdtempSync(join(tmpdir(), "cocurrent-port-")), "token");
      for (const port of [0, -1, 70_000, 1.5]) {
        await expect(startDemoServer({ runtime, tokenFile, port })).rejects.toThrow(/port/);
      }
    });

    it("writes a regular owner-only file", () => {
      const dir = mkdtempSync(join(tmpdir(), "cocurrent-token-"));
      const file = join(dir, "token");
      const token = issueDemoToken(file);
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      const info = lstatSync(file);
      expect(info.isFile()).toBe(true);
      expect(info.mode & 0o777).toBe(0o600);
    });

    it("refuses to follow a symlink", () => {
      const dir = mkdtempSync(join(tmpdir(), "cocurrent-symlink-"));
      const target = join(dir, "elsewhere");
      writeFileSync(target, "x", { mode: 0o644 });
      const link = join(dir, "token");
      symlinkSync(target, link);
      expect(() => issueDemoToken(link)).toThrow(/symlink/);
    });

    it("does not preserve a world-readable mode on reuse", () => {
      const dir = mkdtempSync(join(tmpdir(), "cocurrent-mode-"));
      const file = join(dir, "token");
      writeFileSync(file, "old", { mode: 0o600 });
      chmodSync(file, 0o644);
      issueDemoToken(file);
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
    });

    it("supports rotating an existing regular 0600 file", () => {
      const dir = mkdtempSync(join(tmpdir(), "cocurrent-rotate-"));
      const file = join(dir, "token");
      const first = issueDemoToken(file);
      const second = issueDemoToken(file);
      expect(second).not.toBe(first);
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
    });
  });

  /* ====================================================================== */

  /**
   * Restart re-read. A candidate prepared by one runtime instance must be
   * completed by a DIFFERENT instance on a DIFFERENT pool, because that is what
   * a process restart looks like from the database's point of view.
   *
   * The out-of-process SIGKILL cases live in the local probe under
   * .cocurrent-local/server-readiness/; this is the part that belongs in the
   * package suite.
   */
  describe("restart recovery", () => {
    it("a second runtime on a fresh pool completes work the first one prepared", async () => {
      const preparer = makeRuntime({});
      await admitBoth(preparer, 1, "v1");
      const prepared = await preparer.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");
      const prepRows = await pool.query<{ a: string; j: string; p: string }>(
        `SELECT (SELECT count(*) FROM attempts)::text a,
                (SELECT count(*) FROM runner_jobs)::text j,
                (SELECT count(*) FROM pending_dispatches)::text p`,
      );
      expect(prepRows.rows[0]).toEqual({ a: "1", j: "1", p: "1" });

      // Nothing ran yet: no result exists to mistake for a pass.
      const before = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM attempt_results",
      );
      expect(before.rows[0]?.n).toBe("0");

      // A genuinely separate pool, as a restarted process would have.
      const fresh = createPool(DATABASE_URL)!;
      try {
        const calls: RunnerCall[] = [];
        const restarted = createDemoRuntime({
          pool: fresh,
          projectId: PROJECT,
          epochId: EPOCH,
          baseCommit: BASE,
          specRevision: SPEC,
          bindings: BINDINGS,
          approved: APPROVED,
          runDemoCandidate: async ({ job, attemptId, snapshots }) => {
            calls.push({
              attemptId,
              sequences: snapshots.map((s) =>
                Number((s.manifest as { sequence: number }).sequence),
              ),
              contents: [],
            });
            return {
              candidateDigest: (job as RunnerJob) && candidateOf(job as RunnerJob),
              attemptId,
              status: "passed",
              checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
            } satisfies DemoRunnerResult;
          },
        });

        const ran = await restarted.runCurrent();
        expect(ran.ok).toBe(true);
        // It picked up the attempt the FIRST instance prepared, with that
        // attempt's own dispatched snapshots.
        expect(calls).toHaveLength(1);
        expect(calls[0]?.attemptId).toBe(prepared.attemptId);
        expect(calls[0]?.sequences.toSorted()).toEqual([1, 1]);

        const status = await restarted.readStatus("session.api");
        if (!status.ok) throw new Error("status failed");
        expect((status.status["attempt"] as { attemptId: string }).attemptId).toBe(
          prepared.attemptId,
        );
        expect(status.status["state"]).toBe("current");
      } finally {
        await fresh.end();
      }
    });

    it("an attempt with no stored result is retryable, not silently passed", async () => {
      const preparer = makeRuntime({});
      await admitBoth(preparer, 1, "v1");
      const prepared = await preparer.prepareCurrent();
      if (!prepared.ok) throw new Error("prepare failed");

      // This is the state a process killed mid-execution leaves behind.
      const status = await preparer.readStatus();
      if (!status.ok) throw new Error("status failed");
      expect(status.status["state"]).toBe("pending");
      expect(status.status["result"]).toBeNull();

      // And it is still runnable afterwards.
      const calls: RunnerCall[] = [];
      const runner = makeRuntime({ calls });
      const ran = await runner.runCurrent();
      expect(ran.ok).toBe(true);
      expect(calls.map((c) => c.attemptId)).toEqual([prepared.attemptId]);
    });
  });

  /* ====================================================================== */

  describe("context envelope", () => {
    function withBridge(bridge: () => Promise<unknown>): DemoRuntime {
      return createDemoRuntime({
        pool,
        projectId: PROJECT,
        epochId: EPOCH,
        baseCommit: BASE,
        specRevision: SPEC,
        bindings: BINDINGS,
        approved: APPROVED,
        resolveDemoContext: bridge as never,
        // Eligibility is now a mandatory server fact; without it readContext
        // refuses with ELIGIBILITY_UNAVAILABLE rather than authorizing.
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
    }

    it("publishes the bundle's own fields flat, never the envelope fields", async () => {
      const runtime = withBridge(async () => ({
        ok: true,
        taskId: "task.api",
        bundle: {
          renderedContext: "real text",
          revision: SPEC,
          bundleHash: "a".repeat(64),
          blocked: false,
          blockedReasons: [],
          mandatoryIds: ["req.email"],
          includedIds: ["req.email"],
          deferredIds: [],
          prerequisiteTaskIds: [],
        },
      }));
      const result = await runtime.readContext("session.api", "task.api");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // FLAT: the adapter client reads these directly off the context payload.
      expect(result.context["renderedContext"]).toBe("real text");
      expect(result.context["revision"]).toBe(SPEC);
      expect(result.context["blocked"]).toBe(false);
      // The envelope discriminator must not leak in as if it were bundle data,
      // and the nested wrapper is gone.
      expect(result.context["ok"]).toBeUndefined();
      expect(result.context["bundle"]).toBeUndefined();
      // canStart is present, and it is the SERVER decision.
      expect(result.context["canStart"]).toBe(true);
    });

    it("refuses a refusal envelope with its code and reasons", async () => {
      const runtime = withBridge(async () => ({
        ok: false,
        code: "GRAPH_HASH_MISMATCH",
        reasons: ["approved hash does not match"],
      }));
      const result = await runtime.readContext("session.api", "task.api");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems[0]?.code).toBe("GRAPH_HASH_MISMATCH");
      expect(result.problems[0]?.detail).toContain("approved hash");
    });

    it("refuses a malformed envelope rather than guessing", async () => {
      for (const bad of [null, "text", { bundle: {} }, { ok: true }, { ok: true, bundle: 7 }]) {
        const runtime = withBridge(async () => bad);
        const result = await runtime.readContext("session.api", "task.api");
        expect(result.ok, JSON.stringify(bad)).toBe(false);
      }
    });

    it("refuses an envelope answering for another task", async () => {
      const runtime = withBridge(async () => ({
        ok: true,
        taskId: "task.ui",
        bundle: { renderedContext: "wrong task" },
      }));
      const result = await runtime.readContext("session.api", "task.api");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems[0]?.code).toBe("CONTEXT_TASK_MISMATCH");
    });
  });
});

async function digestOfAttempt(pool: Pool, attemptId: string): Promise<string | null> {
  const res = await pool.query<{ candidate_digest: string }>(
    "SELECT candidate_digest FROM attempts WHERE attempt_id = $1",
    [attemptId],
  );
  return res.rows[0]?.candidate_digest ?? null;
}

function candidateOf(job: RunnerJob): string {
  // Deliberately the shared helper, so a test double cannot invent an identity.
  return candidateDigestSync(job);
}

let candidateDigestSync: (job: RunnerJob) => string;
beforeAll(async () => {
  ({ candidateDigest: candidateDigestSync } = await import("@cocurrent/contracts"));
});
