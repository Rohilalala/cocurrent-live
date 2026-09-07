import { mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { ServiceScheduler, serviceReadiness, storageProbe } from "../src/service.js";
import type { ProjectOwnership } from "../src/ownership.js";

/**
 * Readiness and scheduler correctness. Offline: no database and no container.
 * The DB is a controlled stand-in so failure modes can be produced on demand;
 * the real-database lifecycle evidence lives in the committed probes.
 */

function fakeOwnership(over: Partial<ProjectOwnership> = {}): ProjectOwnership {
  return {
    projectId: "proj.x",
    events: new EventEmitter(),
    held: () => true,
    verify: async () => true,
    release: async () => undefined,
    ...over,
  } as ProjectOwnership;
}

const okPool = { query: async () => ({ rows: [{ n: "2" }] }) } as unknown as Pool;

function schedulerWith(state: string): ServiceScheduler {
  const s = new ServiceScheduler({
    runtime: {} as never,
    pool: okPool,
    projectId: "proj.x",
    ownership: fakeOwnership(),
  });
  // Drive it into the state under test without inventing a new API surface.
  (s as unknown as { state: string }).state = state;
  return s;
}

function inputs(over: Record<string, unknown> = {}) {
  return {
    pool: okPool,
    projectId: "proj.x",
    ownership: fakeOwnership(),
    scheduler: schedulerWith("idle"),
    bindings: [{ sessionId: "s.a", taskId: "t.a" }],
    capabilities: { runDemoCandidate: true, startDemoCapture: true, projectDemoStatus: true },
    requiredCapabilities: ["runDemoCandidate", "startDemoCapture"],
    storageOk: async () => ({ ok: true, detail: "writable" }),
    migrationsOk: async () => ({ ok: true, detail: "schema at 0004" }),
    bootstrapOk: { ok: true, detail: "validated" },
    ...over,
  } as never;
}

describe("readiness enumerates required capabilities", () => {
  it("is ready when every required fact holds", async () => {
    const r = await serviceReadiness(inputs());
    expect(r.state).toBe("ready");
    expect(r.ready).toBe(true);
  });

  it("treats an OMITTED required key as missing", async () => {
    // The defect: the old calculation iterated only the entries present in the
    // map, so a required capability the launcher never reported looked wired.
    const r = await serviceReadiness(
      inputs({ capabilities: { projectDemoStatus: true } }), // both required keys absent
    );
    expect(r.state).toBe("setup_required");
    expect(r.ready).toBe(false);
    const cap = r.checks.find((c) => c.name === "capabilities");
    expect(cap?.ok).toBe(false);
    expect(cap?.detail).toContain("runDemoCandidate");
    expect(cap?.detail).toContain("startDemoCapture");
  });

  it("treats a required key explicitly false as missing", async () => {
    const r = await serviceReadiness(
      inputs({ capabilities: { runDemoCandidate: false, startDemoCapture: true } }),
    );
    expect(r.state).toBe("setup_required");
  });

  it("does not let an absent OPTIONAL capability block readiness", async () => {
    // Omitted entirely: nothing to report about it, and the message must not
    // claim every capability was verified when only the required ones were.
    const omitted = await serviceReadiness(
      inputs({ capabilities: { runDemoCandidate: true, startDemoCapture: true } }),
    );
    expect(omitted.state).toBe("ready");
    const detail = omitted.checks.find((c) => c.name === "capabilities")?.detail ?? "";
    expect(detail).toContain("required capabilities verified");
    expect(detail).not.toContain("all capabilities");

    // Reported as absent: named, still ready.
    const reported = await serviceReadiness(
      inputs({
        capabilities: { runDemoCandidate: true, startDemoCapture: true, projectDemoStatus: false },
      }),
    );
    expect(reported.state).toBe("ready");
    expect(reported.checks.find((c) => c.name === "capabilities")?.detail).toContain(
      "optional reported absent: projectDemoStatus",
    );
  });
});

describe("readiness is gated on the scheduler", () => {
  it.each(["degraded", "stopped", "ownership_lost", "draining"])(
    "is not ready while the scheduler is %s",
    async (state) => {
      // The defect: the scheduler check could be false while the returned state
      // stayed "ready", because only the hard-fact list was consulted.
      const r = await serviceReadiness(inputs({ scheduler: schedulerWith(state) }));
      expect(r.ready, state).toBe(false);
      expect(r.state, state).toBe("not_ready");
    },
  );

  it.each(["idle", "scheduling", "retrying", "starting"])("stays ready while %s", async (state) => {
    const r = await serviceReadiness(inputs({ scheduler: schedulerWith(state) }));
    expect(r.ready, state).toBe(true);
  });
});

describe("readiness reports only what it actually checked", () => {
  it("is not ready when ownership is not held", async () => {
    const r = await serviceReadiness(
      inputs({ ownership: fakeOwnership({ verify: async () => false, held: () => false }) }),
    );
    expect(r.state).toBe("not_ready");
    expect(r.checks.find((c) => c.name === "worker_ownership")?.ok).toBe(false);
  });

  it("is not ready when the database is unavailable, and leaks no URL", async () => {
    const failing = {
      query: async () => {
        throw Object.assign(new Error("nope"), { code: "ECONNREFUSED" });
      },
    } as unknown as Pool;
    const r = await serviceReadiness(inputs({ pool: failing }));
    expect(r.state).toBe("not_ready");
    const db = r.checks.find((c) => c.name === "database");
    expect(db?.detail).toBe("error code ECONNREFUSED");
    expect(db?.detail).not.toMatch(/postgres|@|:\/\//);
  });

  it("is not ready when bootstrap validation failed", async () => {
    const r = await serviceReadiness(
      inputs({ bootstrapOk: { ok: false, detail: "baseline mismatch" } }),
    );
    expect(r.state).toBe("not_ready");
  });
});

describe("storage readiness is proven by writing, not by existence", () => {
  it("accepts a writable directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-a1-store-ok-"));
    try {
      const probe = await storageProbe(dir);
      expect(probe.ok).toBe(true);
      expect(probe.detail).toContain("writable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a directory that EXISTS but cannot be written", async () => {
    // The defect: existsSync was reported as "present and writable".
    const dir = mkdtempSync(join(tmpdir(), "cc-a1-store-ro-"));
    try {
      chmodSync(dir, 0o500);
      const probe = await storageProbe(dir);
      expect(probe.ok).toBe(false);
      expect(probe.detail).toMatch(/not writable|EACCES|EPERM/i);
      const r = await serviceReadiness(inputs({ storageOk: async () => probe }));
      expect(r.state).toBe("not_ready");
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an absent directory", async () => {
    const probe = await storageProbe(join(tmpdir(), `cc-a1-absent-${String(Date.now())}`));
    expect(probe.ok).toBe(false);
  });
});

function throwingRuntime(failTimes: number, error = new Error("connection terminated")) {
  let calls = 0;
  return {
    calls: () => calls,
    runtime: {
      prepareCurrent: async () => {
        calls += 1;
        if (calls <= failTimes) throw error;
        return {
          ok: true,
          attemptId: "att.x",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: {} },
        };
      },
      sourcePosition: async () => ({ specRevision: 1, sequences: {} }),
      runCurrent: async () => ({ ok: true, attemptId: "att.x", status: "passed" }),
    } as never,
  };
}

describe("scheduler exceptions are bounded and visible", () => {
  it("does not swallow a thrown error: it retries with bounded backoff", async () => {
    // The defect: request() ended in .catch(() => undefined), so a thrown
    // database error vanished and the state stayed idle.
    const t = throwingRuntime(2);
    const events: string[] = [];
    const s = new ServiceScheduler({
      runtime: t.runtime,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
      baseBackoffMs: 1,
      sleep: async () => undefined,
      onEvent: (e) => events.push(e),
    });
    s.request("test");
    await s.settle();
    expect(events).toContain("retrying");
    expect(s.currentState().state).toBe("idle");
    expect(t.calls()).toBe(3);
  });

  it("becomes visibly degraded when the error persists", async () => {
    const t = throwingRuntime(99);
    const s = new ServiceScheduler({
      runtime: t.runtime,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
      maxAttemptsPerCycle: 3,
      baseBackoffMs: 1,
      sleep: async () => undefined,
    });
    s.request("test");
    await s.settle();
    const state = s.currentState();
    expect(state.state).toBe("degraded");
    expect(state.problems.map((p) => p.code)).toContain("SCHEDULER_EXCEPTION");
    // And a degraded scheduler must make the service not ready.
    const r = await serviceReadiness(inputs({ scheduler: s }));
    expect(r.ready).toBe(false);
  });

  it("does not allocate a new attempt merely to poll unchanged source", async () => {
    let prepares = 0;
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => {
          prepares += 1;
          return {
            ok: true,
            attemptId: "att.same",
            ordinal: 1,
            replayed: true,
            position: { specRevision: 1, sequences: {} },
          };
        },
        sourcePosition: async () => ({ specRevision: 1, sequences: {} }),
        runCurrent: async () => ({ ok: true, attemptId: "att.same", status: "passed" }),
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
      sleep: async () => undefined,
    });
    s.request("a");
    await s.settle();
    s.request("b");
    await s.settle();
    // Each request prepares once; prepareCurrent REPLAYS for unchanged source,
    // so no new attempt is minted. Nothing here polls on a timer.
    expect(prepares).toBe(2);
  });
});

function slowRuntime(signalSink: { signal?: AbortSignal }) {
  return {
    prepareCurrent: async () => ({
      ok: true,
      attemptId: "att.slow",
      ordinal: 1,
      replayed: false,
      position: { specRevision: 1, sequences: {} },
    }),
    runCurrent: async () => {
      signalSink.signal = undefined;
      return { ok: true, attemptId: "att.slow", status: "passed" };
    },
  } as never;
}

describe("per-attempt supersession cancellation", () => {
  it("hands each job a FRESH signal and never reuses an aborted one", async () => {
    const seen: AbortSignal[] = [];
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => ({
          ok: true,
          attemptId: "att.n",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: {} },
        }),
        sourcePosition: async () => ({ specRevision: 1, sequences: {} }),
        runCurrent: async () => {
          seen.push(s.currentJobSignal());
          return { ok: true, attemptId: "att.n", status: "passed" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
      sleep: async () => undefined,
    });
    s.request("first");
    await s.settle();
    // Nothing was aborted, so reusing the same controller is correct and cheap.
    expect(s.supersede("s.a", 99)).toBe(false);
    s.request("second");
    await s.settle();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[1]?.aborted).toBe(false);

    // But once a controller HAS been aborted, the next job must never inherit
    // it: an attempt that starts already cancelled would never run.
    (s as unknown as { jobAbort: AbortController }).jobAbort.abort();
    s.request("third");
    await s.settle();
    expect(seen).toHaveLength(3);
    expect(seen[2]).not.toBe(seen[1]);
    expect(seen[2]?.aborted).toBe(false);
  });

  it("aborts ONLY a genuinely superseded in-flight job, and not the service", async () => {
    // A real save from one participant must not cancel a job that is already
    // running against that same sequence, nor one that the save completes.
    const gate = Promise.withResolvers<void>();
    const held = gate.promise;
    const s = new ServiceScheduler({
      runtime: {
        prepareCurrent: async () => ({
          ok: true,
          attemptId: "att.f",
          ordinal: 1,
          replayed: false,
          position: { specRevision: 1, sequences: { "s.a": 3, "s.b": 3 } },
        }),
        runCurrent: async () => {
          await held;
          return { ok: true, attemptId: "att.f", status: "passed" };
        },
      } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
      sleep: async () => undefined,
    });
    s.request("start");
    await new Promise((r) => setTimeout(r, 5));
    const jobSignal = s.currentJobSignal();

    // Same sequence the job is running: not a supersession.
    expect(s.supersede("s.a", 3)).toBe(false);
    expect(jobSignal.aborted).toBe(false);
    // An unknown session: nothing to supersede.
    expect(s.supersede("s.zzz", 9)).toBe(false);
    expect(jobSignal.aborted).toBe(false);
    // Genuinely newer: cancel THIS job only.
    expect(s.supersede("s.a", 4)).toBe(true);
    expect(jobSignal.aborted).toBe(true);
    expect(s.signal.aborted).toBe(false);
    expect(s.currentState().state).not.toBe("stopped");
    gate.resolve();
    await s.settle();
  });

  it("ownership loss aborts both the job and the service lifecycle", async () => {
    const ownership = fakeOwnership();
    const s = new ServiceScheduler({
      runtime: slowRuntime({}),
      pool: okPool,
      projectId: "proj.x",
      ownership,
      sleep: async () => undefined,
    });
    const jobSignal = s.currentJobSignal();
    ownership.events.emit("lost", { reason: "connection closed" });
    expect(s.signal.aborted).toBe(true);
    expect(jobSignal.aborted).toBe(true);
    expect(s.currentState().state).toBe("ownership_lost");
  });

  it("refuses to schedule after ownership is lost", async () => {
    const ownership = fakeOwnership();
    const run = vi.fn();
    const s = new ServiceScheduler({
      runtime: { prepareCurrent: run, runCurrent: run } as never,
      pool: okPool,
      projectId: "proj.x",
      ownership,
      sleep: async () => undefined,
    });
    ownership.events.emit("lost", { reason: "terminated" });
    s.request("after loss");
    await s.settle();
    expect(run).not.toHaveBeenCalled();
  });
});
