/**
 * State-logic tests.
 *
 * These guard the distinctions the interface exists to keep straight: workflow
 * state is not verification state, task priority is not requirement priority,
 * an exit code is not a current pass, and nothing is available by default.
 */
import { describe, expect, test } from "vitest";
import { parse, href, ROUTES } from "../src/lib/router.js";
import {
  AUTHORITATIVE_STATES,
  BINDING_STATE,
  CANDIDATE_STATUS,
  COVERAGE_LIMITED_STATES,
  NON_AUTHORITATIVE_STATES,
  PRE_EXECUTION_STATES,
  TASK_PRIORITY,
  TASK_WORKFLOW_STATE,
  capabilityReason,
  refuseMutation,
  resolve,
  unavailable,
  TRANSPORT,
} from "../src/data/source.js";
import { authorityOf } from "../src/components.js";
import * as fx from "../src/data/fixtures.js";

describe("router", () => {
  test("defaults to the hierarchy screen", () => {
    expect(parse("").route).toBe("hierarchy");
    expect(parse("#/").route).toBe("hierarchy");
  });

  test("an unknown route falls back rather than rendering nothing", () => {
    expect(parse("#/nope").route).toBe("hierarchy");
  });

  test("an unknown tab falls back to the route's default tab", () => {
    expect(parse("#/knowledge/bogus").tab).toBe("graph");
    expect(parse("#/devices/bogus").tab).toBe("pair");
  });

  test("known tabs are preserved", () => {
    expect(parse("#/knowledge/import").tab).toBe("import");
    expect(parse("#/activity/sessions").tab).toBe("sessions");
  });

  test("the inspector route carries project and member ids", () => {
    expect(parse("#/context/proj-1/mem-2").params).toEqual(["proj-1", "mem-2"]);
  });

  test("every declared route parses back to itself", () => {
    for (const r of ROUTES) expect(parse(`#${r.path}`).route).toBe(r.id);
  });

  test("href keeps the query string so a mode flag survives navigation", () => {
    expect(href("activity", "sessions")).toContain("#/activity/sessions");
  });
});

describe("state vocabularies stay separate", () => {
  test("candidate status is the ten-value wire enum", () => {
    expect(CANDIDATE_STATUS).toHaveLength(10);
    expect(CANDIDATE_STATUS).toContain("superseded");
    expect(CANDIDATE_STATUS).toContain("setup_required");
  });

  test("binding state is the six-value wire enum and includes context_stale", () => {
    expect(BINDING_STATE).toHaveLength(6);
    expect(BINDING_STATE).toContain("context_stale");
  });

  test("task workflow state shares no member with candidate status", () => {
    expect(TASK_WORKFLOW_STATE).toHaveLength(4);
    for (const w of TASK_WORKFLOW_STATE) {
      expect(CANDIDATE_STATUS).not.toContain(w);
    }
  });

  test("task workflow state shares no member with binding state", () => {
    for (const w of TASK_WORKFLOW_STATE) expect(BINDING_STATE).not.toContain(w);
  });

  test("task priority is its own domain, not requirement MoSCoW priority", () => {
    expect(TASK_PRIORITY).toEqual(["P1", "P2", "P3"]);
    for (const p of TASK_PRIORITY) {
      expect(["must", "should", "could"]).not.toContain(p);
    }
  });

  test("the four authority classes partition the candidate enum exactly once", () => {
    const all = [
      ...PRE_EXECUTION_STATES,
      ...NON_AUTHORITATIVE_STATES,
      ...COVERAGE_LIMITED_STATES,
      ...AUTHORITATIVE_STATES,
    ];
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(all)).toEqual(new Set(CANDIDATE_STATUS));
  });
});

describe("authority of a status", () => {
  test("only passed and failed are authoritative", () => {
    expect(authorityOf("passed")).toBe("authoritative");
    expect(authorityOf("failed")).toBe("authoritative");
  });

  test("a superseded result is never authoritative", () => {
    expect(authorityOf("superseded")).toBe("non-authoritative");
  });

  test("checking and cancelled do not establish a result", () => {
    expect(authorityOf("checking")).toBe("non-authoritative");
    expect(authorityOf("cancelled")).toBe("non-authoritative");
  });

  test("setup_required and conflict are pre-execution, not failures of the code", () => {
    expect(authorityOf("setup_required")).toBe("pre-execution");
    expect(authorityOf("conflict")).toBe("pre-execution");
  });

  test("incomplete is coverage-limited", () => {
    expect(authorityOf("incomplete")).toBe("coverage-limited");
  });
});

describe("availability is closed by default", () => {
  test("resolve returns unavailable with a reason when fixtures are off", () => {
    const r = resolve("tasks", () => [1, 2, 3]);
    expect(r.kind).toBe("unavailable");
    if (r.kind !== "unavailable") throw new Error("expected unavailable");
    expect(r.reason).toMatch(/CAPABILITY_MISSING/);
  });

  test("every capability has a non-empty reason", () => {
    for (const id of ["liveContext", "harnessDetection", "tasks", "threads", "identity"]) {
      expect(capabilityReason(id).length).toBeGreaterThan(20);
    }
  });

  test("an unknown capability still yields a safe reason, never a success", () => {
    expect(capabilityReason("nope")).toMatch(/[Nn]ot available/);
  });

  test("a mutation attempt always refuses and never reports success", () => {
    const r = refuseMutation("taskMutation");
    expect(r.kind).toBe("error");
    expect(r.detail).toMatch(/CAPABILITY_MISSING/);
  });

  test("unavailable() carries its reason", () => {
    expect(unavailable("because").reason).toBe("because");
  });

  test("the transport boundary is recorded as unresolved, not as impossible", () => {
    expect(TRANSPORT.state).toBe("unresolved");
    expect(TRANSPORT.proposal).toMatch(/GATE1-TRANSPORT/);
  });
});

describe("fixtures never fabricate the things that must stay honest", () => {
  test("no fixture describes native-client detection", () => {
    const text = JSON.stringify(
      Object.entries(fx).map(([, f]) => (typeof f === "function" ? f("fx.session.ui") : f)),
    );
    expect(text).not.toMatch(/installed/i);
    expect(text).not.toMatch(/\bv?\d+\.\d+\.\d+\b(?!-fixture)/);
  });

  test("every fixture identifier is prefixed so it cannot pass as a record", () => {
    for (const p of fx.projects()) expect(p.id.startsWith("fx.")).toBe(true);
    for (const t of fx.tasks()) expect(t.id.startsWith("fx.")).toBe(true);
    for (const s of fx.sessions()) expect(s.id.startsWith("fx.")).toBe(true);
  });

  test("fixture runs include a superseded result that is not current", () => {
    const superseded = fx.runs().find((r) => r.status === "superseded");
    expect(superseded).toBeDefined();
    expect(superseded?.current).toBe(false);
    expect(superseded?.supersededBy).toBeTruthy();
  });

  test("a passing check inside a superseded run is still not current evidence", () => {
    const superseded = fx.runs().find((r) => r.status === "superseded");
    expect(superseded?.checks.some((c) => c.exitCode === 0)).toBe(true);
    expect(authorityOf(superseded?.status ?? "")).toBe("non-authoritative");
  });

  test("a run with an excluded participant reports lowered coverage authority", () => {
    const failed = fx.runs().find((r) => r.excludedSessions.length > 0);
    expect(failed?.coverage?.authorityReason).toMatch(/excluded/i);
  });

  test("a setup_required run has no executed image digest", () => {
    const setup = fx.runs().find((r) => r.status === "setup_required");
    expect(setup?.executedImageDigest).toBeNull();
    expect(setup?.setupMissing?.length).toBeGreaterThan(0);
  });

  test("every fixture task workflow value is a declared workflow state", () => {
    for (const t of fx.tasks()) expect(TASK_WORKFLOW_STATE).toContain(t.workflow);
  });

  test("every fixture session binding value is a declared binding state", () => {
    for (const s of fx.sessions()) expect(BINDING_STATE).toContain(s.bindingState);
  });

  test("a stale context bundle blocks canStart and says why", () => {
    const b = fx.contextBundle("fx.session.ui");
    expect(b.canStart).toBe(false);
    expect(b.blockedReasons[0]?.code).toBe("STALE_CONTEXT");
  });

  test("a fresh context bundle can start and lists mandatory ids", () => {
    const b = fx.contextBundle("fx.session.api");
    expect(b.canStart).toBe(true);
    expect(b.blockedReasons).toHaveLength(0);
    expect(b.mandatoryIds.length).toBeGreaterThan(0);
  });

  test("knowledge fixtures include an unresolvable citation", () => {
    expect(fx.knowledge().evidence.some((e) => e.state === "missing")).toBe(true);
  });
});
