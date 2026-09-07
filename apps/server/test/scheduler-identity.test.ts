import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { ServiceScheduler } from "../src/service.js";
import type { ProjectOwnership } from "../src/ownership.js";

/**
 * Deterministic interleaving around preparation, tracking and execution.
 *
 * Three defects are pinned here, each reproduced by the coordinator against
 * f7489f7:
 *
 *  1. Tracking asked `sourcePosition()` — which reads the LATEST source —
 *     instead of the position of the job actually dispatched. A save admitted
 *     between preparing and tracking was therefore attributed to the older
 *     attempt, and `supersede()` refused to cancel it.
 *  2. Ownership lost inside `prepareCurrent` still produced one `runCurrent`
 *     call, and the cycle then reported `idle` with problems cleared.
 *  3. `describeError` fell back to the raw `Error.message`, so anything a
 *     driver put in that string reached `currentState().problems`.
 *
 * Every seam here is a labelled control-flow double. No database, container or
 * process is involved; the real-process fail-closed evidence is the lifecycle
 * probe's exit-3 cases, which these do not replace.
 */

const okPool = { query: async () => ({ rows: [] }) } as unknown as Pool;

function ownership(): ProjectOwnership & { held: () => boolean } {
  let live = true;
  const events = new EventEmitter();
  return {
    projectId: "proj.x",
    events,
    held: () => live,
    verify: async () => live,
    release: async () => {
      live = false;
    },
    // Test handle: end ownership the way the real lock does.
    lose(reason: string) {
      live = false;
      events.emit("lost", { reason });
    },
  } as never;
}

describe("supersession tracks the attempt that was actually dispatched", () => {
  it("cancels a job whose dispatched sequence is behind, even when latest source has moved on", async () => {
    // The job is dispatched against sequence 1. Latest source is already at 2 —
    // reading it for tracking recorded 2 for a sequence-1 attempt, and
    // supersede(session, 2) then found nothing newer to cancel.
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => ({
          ok: true,
          attemptId: "att.seq1",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: { "session.a": 1 } },
        }),
        // Deliberately ahead of the dispatched job.
        sourcePosition: async () => ({ specRevision: 1, sequences: { "session.a": 2 } }),
        runCurrent: async () => {
          started.resolve();
          await release.promise;
          return { ok: true, attemptId: "att.seq1", status: "cancelled" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      sleep: async () => undefined,
    });
    s.request("dispatch");
    await started.promise;
    const jobSignal = s.currentJobSignal();

    expect(s.supersede("session.a", 2)).toBe(true);
    expect(jobSignal.aborted).toBe(true);
    // Only the job. The service lifecycle is untouched.
    expect(s.signal.aborted).toBe(false);

    release.resolve();
    await s.settle();
  });

  it("applies a save admitted while preparation is still awaiting", async () => {
    // There is no in-flight job to compare against yet, so the admission used to
    // be dropped and the already-superseded job ran with a live signal.
    const preparing = Promise.withResolvers<void>();
    const finishPreparing = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let signalWhenRunning: AbortSignal | undefined;

    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          preparing.resolve();
          await finishPreparing.promise;
          return {
            ok: true,
            attemptId: "att.old",
            ordinal: 1,
            replayed: false,
            position: { specRevision: 1, sequences: { "session.a": 1 } },
          };
        },
        sourcePosition: async () => ({ specRevision: 1, sequences: { "session.a": 1 } }),
        runCurrent: async () => {
          signalWhenRunning = s.currentJobSignal();
          started.resolve();
          await release.promise;
          return { ok: true, attemptId: "att.old", status: "cancelled" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      sleep: async () => undefined,
    });

    s.request("dispatch");
    await preparing.promise;
    // Admitted mid-preparation: nothing is in flight to cancel yet.
    expect(s.supersede("session.a", 2)).toBe(false);
    finishPreparing.resolve();
    await started.promise;

    // ...but it must not be forgotten: the job starts already cancelled.
    expect(signalWhenRunning?.aborted).toBe(true);

    release.resolve();
    await s.settle();
  });

  it("does not cancel a job an admission merely completes, and never reuses an aborted controller", async () => {
    const seen: AbortSignal[] = [];
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => ({
          ok: true,
          attemptId: "att.pair",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: { "session.a": 3, "session.b": 3 } },
        }),
        sourcePosition: async () => ({
          specRevision: 1,
          sequences: { "session.a": 3, "session.b": 3 },
        }),
        runCurrent: async () => {
          seen.push(s.currentJobSignal());
          return { ok: true, attemptId: "att.pair", status: "passed" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      sleep: async () => undefined,
    });

    s.request("first");
    await s.settle();
    // A session the job does not cover supersedes nothing.
    expect(s.supersede("session.zzz", 99)).toBe(false);

    s.request("second");
    await s.settle();

    expect(seen).toHaveLength(2);
    // No controller handed to a job was already aborted.
    expect(seen.every((sig) => sig.aborted === false)).toBe(true);
  });
});

describe("lifecycle state survives awaits", () => {
  it("does not run a candidate when ownership ends inside prepareCurrent", async () => {
    const own = ownership() as ProjectOwnership & { lose: (r: string) => void };
    const runCurrent = vi.fn(async () => ({
      ok: true,
      attemptId: "att.lost",
      status: "passed",
    }));
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          own.lose("synthetic ownership loss during preparation");
          return {
            ok: true,
            attemptId: "att.lost",
            ordinal: 1,
            replayed: false,
            position: { specRevision: 1, sequences: { "session.a": 1 } },
          };
        },
        sourcePosition: async () => ({ specRevision: 1, sequences: { "session.a": 1 } }),
        runCurrent,
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: own,
      sleep: async () => undefined,
    });

    s.request("loss during prepare");
    await s.settle();

    expect(runCurrent).not.toHaveBeenCalled();
    const state = s.currentState();
    expect(state.state).toBe("ownership_lost");
    // The terminal problem is preserved, not cleared by a healthy-looking finish.
    expect(state.problems.map((p) => p.code)).toContain("OWNERSHIP_LOST");
    expect(s.signal.aborted).toBe(true);
  });

  it("keeps ownership_lost when a late success lands after the loss", async () => {
    const own = ownership() as ProjectOwnership & { lose: (r: string) => void };
    const inRun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => ({
          ok: true,
          attemptId: "att.late",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: { "session.a": 1 } },
        }),
        sourcePosition: async () => ({ specRevision: 1, sequences: { "session.a": 1 } }),
        runCurrent: async () => {
          inRun.resolve();
          await release.promise;
          return { ok: true, attemptId: "att.late", status: "passed" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: own,
      sleep: async () => undefined,
    });

    s.request("run");
    await inRun.promise;
    own.lose("ownership ended mid-execution");
    release.resolve();
    await s.settle();

    expect(s.currentState().state).toBe("ownership_lost");
    expect(s.currentState().problems.map((p) => p.code)).toContain("OWNERSHIP_LOST");
  });

  it("keeps draining when shutdown begins during preparation", async () => {
    const preparing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const runCurrent = vi.fn(async () => ({ ok: true, attemptId: "att.d", status: "passed" }));
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          preparing.resolve();
          await finish.promise;
          return {
            ok: true,
            attemptId: "att.d",
            ordinal: 1,
            replayed: false,
            position: { specRevision: 1, sequences: {} },
          };
        },
        sourcePosition: async () => ({ specRevision: 1, sequences: {} }),
        runCurrent,
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      sleep: async () => undefined,
    });

    s.request("run");
    await preparing.promise;
    const shutdown = s.shutdown();
    finish.resolve();
    await shutdown;

    expect(runCurrent).not.toHaveBeenCalled();
    // shutdown() ends at "stopped"; what must never happen is a healthy idle.
    expect(s.currentState().state).toBe("stopped");
  });
});

describe("scheduler diagnostics carry no raw error text", () => {
  it("never reflects an error message into state or emitted diagnostics", async () => {
    // Stands in for anything a driver puts in a message: a DSN, a statement, a
    // token echoed back by a server. Synthetic; no real credential exists here.
    const marker = "SYNTHETIC_PRIVATE_ERROR_MARKER";
    const events: unknown[] = [];
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          throw new Error(`connect failed for ${marker}`);
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      maxAttemptsPerCycle: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      onEvent: (event, payload) => events.push({ event, payload }),
    });

    s.request("error redaction");
    await s.settle();

    const state = s.currentState();
    expect(state.state).toBe("degraded");
    // The named code and its visibility are retained.
    expect(state.problems.map((p) => p.code)).toContain("SCHEDULER_EXCEPTION");
    expect(JSON.stringify(state)).not.toContain(marker);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it("keeps a short identifier-shaped code, which is what makes a failure diagnosable", async () => {
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          throw Object.assign(new Error("connection to 10.0.0.1:5432 refused"), {
            code: "ECONNREFUSED",
          });
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      maxAttemptsPerCycle: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
    });

    s.request("code kept");
    await s.settle();

    const problems = s.currentState().problems;
    expect(problems[0]?.code).toBe("SCHEDULER_EXCEPTION");
    expect(problems[0]?.detail).toBe("ECONNREFUSED");
  });

  it("refuses a code that is really a message in disguise", async () => {
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          throw Object.assign(new Error("boom"), {
            code: "password authentication failed for user cocurrent@db",
          });
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: ownership(),
      maxAttemptsPerCycle: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
    });

    s.request("bad code");
    await s.settle();

    const detail = s.currentState().problems[0]?.detail ?? "";
    expect(detail).not.toContain("password");
    expect(detail).not.toContain("cocurrent@db");
    expect(detail).toBe("Error");
  });
});
