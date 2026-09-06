import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import {
  createDemoRuntime,
  type ContextEligibilityFacts,
  type DemoRuntime,
} from "../src/demo-runtime.js";

/**
 * The context authorization path. Offline: this endpoint performs no database
 * operation, so no database is required or used.
 *
 * Peer modules are NOT imported here. The real Aayush bridge and the real Satyam
 * client are exercised separately as a labelled connection check against C1's
 * pinned integration checkout; coupling a committed test to that checkout would
 * make my suite depend on a directory I do not own.
 */

const PROJECT = "proj.pilot";
const BINDINGS = [
  { sessionId: "session.api", taskId: "task.api" },
  { sessionId: "session.ui", taskId: "task.ui" },
];

/** Shaped like a real DomainContextBundle, with the fields the client needs. */
const BUNDLE = {
  renderedContext: "## task.api\nImplement the email contract.",
  revision: 1,
  bundleHash: "a".repeat(64),
  blocked: false,
  blockedReasons: [],
  mandatoryIds: ["req.email", "ctr.email", "task.api", "cmp.api", "ac.email", "ac.manual"],
  includedIds: ["req.email", "ctr.email", "task.api", "cmp.api", "ac.email", "ac.manual"],
  deferredIds: [],
  prerequisiteTaskIds: [],
  contractBoundaries: ["ctr.email"],
  renderedBytes: 42,
  budgetBytes: 100_000,
};

const APPROVED_REF = { projectId: PROJECT, specRevision: 1, graphHash: "g".repeat(64) };

const ELIGIBLE: ContextEligibilityFacts = {
  expectedSpecRevision: 1,
  expectedIntentRevision: 1,
  currentIntentRevision: 1,
  satisfiedPrerequisiteTaskIds: [],
  ambiguousTaskIds: [],
  scopeEligibility: "granted",
  scopeConflicts: [],
  verificationSetupComplete: true,
};

/** The context path never queries; a pool that throws proves that. */
const noDbPool = {
  query: () => {
    throw new Error("the context path must not touch the database");
  },
} as unknown as Pool;

function makeRuntime(over: Record<string, unknown> = {}): DemoRuntime {
  return createDemoRuntime({
    pool: noDbPool,
    projectId: PROJECT,
    epochId: "epoch.demo",
    baseCommit: "a".repeat(40),
    specRevision: 1,
    bindings: BINDINGS,
    approved: {
      graph: { schemaVersion: "0.2.0" },
      approvedRef: APPROVED_REF,
      graphHash: "g".repeat(64),
      profile: { profileId: "profile.demo" },
      checkProfileDigest: "c".repeat(64),
      runnerImageDigest: `sha256:${"b".repeat(64)}`,
      imageIdentityKind: "registry-manifest",
      policyVersion: "0.2.0",
    },
    resolveDemoContext: async ({ taskId }) => ({
      ok: true,
      taskId,
      bundle: { ...BUNDLE },
    }),
    getContextEligibility: () => ELIGIBLE,
    ...over,
  } as never);
}

/** Exactly what packages/adapters decodeDemoContext requires on the payload. */
const CLIENT_REQUIRED = [
  "sessionId",
  "taskId",
  "renderedContext",
  "revision",
  "bundleHash",
  "blocked",
  "canStart",
  "mandatoryIds",
  "includedIds",
  "deferredIds",
];

describe("the context payload satisfies the adapter client contract", () => {
  it("is FLAT: every field the client requires sits directly on context", async () => {
    const result = await makeRuntime().readContext("session.api", "task.api");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const missing = CLIENT_REQUIRED.filter((k) => !Object.hasOwn(result.context, k));
    // BEFORE this change the payload was { sessionId, taskId, bundle } and the
    // client refused with exactly this list.
    expect(missing).toEqual([]);
  });

  it("keeps the approved revision from the actual bundle", async () => {
    const result = await makeRuntime().readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected context");
    expect(result.context["revision"]).toBe(1);
    expect(result.context["bundleHash"]).toBe(BUNDLE.bundleHash);
    expect(result.context["projectId"]).toBe(PROJECT);
  });

  it("carries the server decision, not a bundle field", async () => {
    const result = await makeRuntime().readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected context");
    expect(result.context["canStart"]).toBe(true);
    expect(result.context["verificationState"]).toBe("ready");
    expect(result.context["reasons"]).toEqual([]);
  });
});

describe("only the server decides canStart", () => {
  it("ignores a spoofed canStart:true arriving on the bundle", async () => {
    const runtime = makeRuntime({
      resolveDemoContext: async ({ taskId }: { taskId: string }) => ({
        ok: true,
        taskId,
        // A compromised or model-supplied bundle asserting its own authorization.
        bundle: { ...BUNDLE, canStart: true },
      }),
      getContextEligibility: () => ({ ...ELIGIBLE, scopeEligibility: "no_lease" as const }),
    });
    const result = await runtime.readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected a bounded denial, not a refusal");
    expect(result.context["canStart"]).toBe(false);
    expect((result.context["reasons"] as { code: string }[]).map((r) => r.code)).toContain(
      "SCOPE_NOT_LEASED",
    );
  });

  it("ignores a spoofed canStart even when everything else is eligible", async () => {
    const runtime = makeRuntime({
      resolveDemoContext: async ({ taskId }: { taskId: string }) => ({
        ok: true,
        taskId,
        bundle: { ...BUNDLE, blocked: true, canStart: true },
      }),
    });
    const result = await runtime.readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected a bounded denial");
    expect(result.context["canStart"]).toBe(false);
  });
});

describe("eligibility is a server fact and is never assumed", () => {
  it("refuses when the callback is absent", async () => {
    const runtime = makeRuntime({ getContextEligibility: undefined });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["ELIGIBILITY_UNAVAILABLE"]);
  });

  it("refuses when eligibility cannot be resolved", async () => {
    const runtime = makeRuntime({ getContextEligibility: () => null });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["ELIGIBILITY_UNAVAILABLE"]);
  });

  const denials: Array<[string, Partial<ContextEligibilityFacts>, string]> = [
    ["a stale spec revision", { expectedSpecRevision: 0 }, "STALE_CONTEXT"],
    [
      "a stale intent",
      { expectedIntentRevision: 0, currentIntentRevision: 2 },
      "REVISION_CONFLICT",
    ],
    ["an ambiguous intent", { ambiguousTaskIds: ["task.api"] }, "AMBIGUOUS_INTENT"],
    ["no scope lease", { scopeEligibility: "no_lease" }, "SCOPE_NOT_LEASED"],
    ["a scope conflict", { scopeEligibility: "conflict" }, "SCOPE_CONFLICT"],
    [
      "a blocking scope overlap",
      { scopeConflicts: [{ severity: "blocking" as const }] },
      "SCOPE_CONFLICT",
    ],
  ];

  it.each(denials)("returns canStart:false for %s", async (_label, facts, code) => {
    const runtime = makeRuntime({ getContextEligibility: () => ({ ...ELIGIBLE, ...facts }) });
    const result = await runtime.readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected a bounded denial, not a refusal");
    expect(result.context["canStart"]).toBe(false);
    expect((result.context["reasons"] as { code: string }[]).map((r) => r.code)).toContain(code);
  });

  it("reports an unmet prerequisite", async () => {
    const runtime = makeRuntime({
      resolveDemoContext: async ({ taskId }: { taskId: string }) => ({
        ok: true,
        taskId,
        bundle: { ...BUNDLE, prerequisiteTaskIds: ["task.setup"] },
      }),
    });
    const result = await runtime.readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected a bounded denial");
    expect(result.context["canStart"]).toBe(false);
    expect((result.context["reasons"] as { code: string }[]).map((r) => r.code)).toContain(
      "PREREQUISITES_INCOMPLETE",
    );
  });

  it("serves context with verificationState setup_required without blocking coding", async () => {
    const runtime = makeRuntime({
      getContextEligibility: () => ({ ...ELIGIBLE, verificationSetupComplete: false }),
    });
    const result = await runtime.readContext("session.api", "task.api");
    if (!result.ok) throw new Error("expected context");
    expect(result.context["canStart"]).toBe(true);
    expect(result.context["verificationState"]).toBe("setup_required");
  });
});

describe("identity and refusals never release graph text", () => {
  it("refuses an unbound session and a mismatched task", async () => {
    const runtime = makeRuntime();
    for (const [s, t] of [
      ["session.other", "task.api"],
      ["session.api", "task.ui"],
    ]) {
      const result = await runtime.readContext(s!, t!);
      expect(result.ok, `${s}/${t}`).toBe(false);
    }
  });

  it("propagates an Aayush refusal with its structured code and reasons", async () => {
    const runtime = makeRuntime({
      resolveDemoContext: async () => ({
        ok: false,
        code: "GRAPH_HASH_MISMATCH",
        reasons: ["approved hash differs from the bound graph"],
      }),
    });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("GRAPH_HASH_MISMATCH");
    // Not "[object Object]".
    expect(result.problems[0]?.detail).toBe("approved hash differs from the bound graph");
  });

  it("refuses a project mismatch before releasing anything", async () => {
    const runtime = makeRuntime({
      approved: {
        graph: {},
        approvedRef: { projectId: "proj.other", specRevision: 1 },
        profile: {},
        checkProfileDigest: "c".repeat(64),
        runnerImageDigest: `sha256:${"b".repeat(64)}`,
        imageIdentityKind: "registry-manifest",
        policyVersion: "0.2.0",
      },
    });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["PROJECT_MISMATCH"]);
  });

  it("refuses a graph hash mismatch on the approved reference", async () => {
    const runtime = makeRuntime({
      approved: {
        graph: {},
        approvedRef: { projectId: PROJECT, specRevision: 1, graphHash: "z".repeat(64) },
        graphHash: "g".repeat(64),
        profile: {},
        checkProfileDigest: "c".repeat(64),
        runnerImageDigest: `sha256:${"b".repeat(64)}`,
        imageIdentityKind: "registry-manifest",
        policyVersion: "0.2.0",
      },
    });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["GRAPH_HASH_MISMATCH"]);
  });

  it("refuses an unresolved approved revision rather than inventing one", async () => {
    const runtime = makeRuntime({
      approved: {
        graph: {},
        approvedRef: { projectId: PROJECT },
        profile: {},
        checkProfileDigest: "c".repeat(64),
        runnerImageDigest: `sha256:${"b".repeat(64)}`,
        imageIdentityKind: "registry-manifest",
        policyVersion: "0.2.0",
      },
    });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["APPROVED_REVISION_UNRESOLVED"]);
  });
});

describe("capture activation follows the decision", () => {
  it("is awaited on an eligible request", async () => {
    // A labelled SPY: this proves callback ordering only. It is not evidence of
    // Chokidar, native integration or live capture.
    const order: string[] = [];
    const spy = vi.fn(async () => {
      await Promise.resolve();
      order.push("activated");
    });
    const runtime = makeRuntime({ onContextReady: spy });
    const result = await runtime.readContext("session.api", "task.api");
    order.push("responded");
    expect(result.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ sessionId: "session.api", taskId: "task.api" });
    // Awaited BEFORE the authorized response.
    expect(order).toEqual(["activated", "responded"]);
  });

  it("is never called on a denial or a refusal", async () => {
    const spy = vi.fn();
    for (const over of [
      { getContextEligibility: () => ({ ...ELIGIBLE, scopeEligibility: "no_lease" as const }) },
      { getContextEligibility: undefined },
      { resolveDemoContext: async () => ({ ok: false, code: "REFUSED", reasons: ["no"] }) },
    ]) {
      const runtime = makeRuntime({ ...over, onContextReady: spy });
      await runtime.readContext("session.api", "task.api");
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses the request when activation fails", async () => {
    const runtime = makeRuntime({
      onContextReady: async () => {
        throw new Error("watcher unavailable");
      },
    });
    const result = await runtime.readContext("session.api", "task.api");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.code)).toEqual(["CAPTURE_ACTIVATION_FAILED"]);
    expect(result.problems[0]?.detail).toContain("watcher unavailable");
  });

  it("re-evaluates eligibility on every request rather than caching authorization", async () => {
    let granted = true;
    const runtime = makeRuntime({
      getContextEligibility: () => ({
        ...ELIGIBLE,
        scopeEligibility: granted ? ("granted" as const) : ("no_lease" as const),
      }),
    });
    const first = await runtime.readContext("session.api", "task.api");
    if (!first.ok) throw new Error("expected context");
    expect(first.context["canStart"]).toBe(true);

    granted = false;
    const second = await runtime.readContext("session.api", "task.api");
    if (!second.ok) throw new Error("expected a bounded denial");
    expect(second.context["canStart"]).toBe(false);
  });

  it("works with no activation callback, which attaches no capture at all", async () => {
    const result = await makeRuntime().readContext("session.api", "task.api");
    expect(result.ok).toBe(true);
    // Nothing here starts a watcher; omitting the callback means this component
    // has no capture activation attached, and claims none.
  });
});
