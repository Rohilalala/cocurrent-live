import { describe, expect, it } from "vitest";
import {
  OPERATIONS,
  commandFor,
  commandForMcpTool,
  defNameFor,
  isOperation,
  missingOperationDefinitions,
} from "../src/operations.js";
import {
  commandCatalog,
  protocolResponses,
  protocolSchema,
  requirementEdgeSchema,
  requirementNodeSchema,
} from "../src/schemas.js";
import {
  validateAgentReport,
  validateDef,
  validateEvent,
  validateHeartbeat,
  validateOperationInput,
  validateOperationResult,
  validateSchema,
  validateRequirementsGraph,
  validateSnapshot,
} from "../src/validate.js";
import { growth } from "./growth.js";

const defineInput = {
  protocolVersion: "0.2.0",
  requestId: "req.abc-1",
  projectId: "p1",
  sessionId: "s1",
  args: {
    intent: {
      taskIds: ["TASK-1"],
      requirementIds: ["REQ-1"],
      contractIds: ["API-1"],
      plannedPaths: ["src/invoice/total.ts"],
      summary: "add the invoice total field",
      expectedSpecRevision: 4,
      expectedIntentRevision: 0,
    },
  },
};

function issuePaths(value: ReturnType<typeof validateOperationInput>): string[] {
  return value.ok ? [] : value.issues.map((i) => i.path);
}

describe("operation catalog", () => {
  it("covers every catalogued operation with a strict Input and Result definition", () => {
    expect(missingOperationDefinitions()).toEqual([]);
    expect(OPERATIONS.length).toBe(commandCatalog.commands.length);
  });

  it("maps dotted operation names onto schema definition names", () => {
    expect(defNameFor("define", "Input")).toBe("Input_define");
    expect(defNameFor("spec.approve", "Result")).toBe("Result_spec_approve");
    expect(defNameFor("project.configure", "Data")).toBe("Data_project_configure");
  });

  it("resolves commands by name and by MCP tool name", () => {
    expect(commandFor("define")?.mcpTool).toBe("cocurrent_define");
    expect(commandForMcpTool("cocurrent_spec_approve")?.role).toBe("lead");
    expect(commandFor("not.a.command")).toBeUndefined();
    expect(isOperation("define")).toBe(true);
    expect(isOperation("Define")).toBe(false);
  });

  it("agrees with specs/protocol-responses.json on the operation set", () => {
    expect(Object.keys(protocolResponses.operations).toSorted()).toEqual(OPERATIONS.toSorted());
  });

  it("requires every documented result field to exist in the matching Data definition", () => {
    for (const [operation, entry] of Object.entries(protocolResponses.operations)) {
      const dataDef = protocolSchema.$defs[defNameFor(operation, "Data")] as
        { required?: string[] } | undefined;
      expect(dataDef, `${operation} has no Data definition`).toBeDefined();
      for (const field of entry.requiredData) {
        expect(dataDef?.required ?? [], `${operation}.${field}`).toContain(field);
      }
    }
  });
});

describe("operation input validation", () => {
  it("accepts a well-formed define request", () => {
    expect(validateOperationInput("define", defineInput)).toEqual({ ok: true });
  });

  it("rejects an unknown operation instead of validating loosely", () => {
    const outcome = validateOperationInput("define.please", defineInput);
    expect(outcome.ok).toBe(false);
  });

  it("rejects an unknown top-level field", () => {
    const outcome = validateOperationInput("define", { ...defineInput, extra: 1 });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok)
      expect(outcome.issues.some((i) => i.keyword === "additionalProperties")).toBe(true);
  });

  it("rejects an unknown field nested inside args", () => {
    const outcome = validateOperationInput("define", {
      ...defineInput,
      args: { intent: defineInput.args.intent, hint: "x" },
    });
    expect(outcome.ok).toBe(false);
  });

  it("rejects a wrong protocol version", () => {
    const outcome = validateOperationInput("define", { ...defineInput, protocolVersion: "0.1.0" });
    expect(outcome.ok).toBe(false);
    expect(issuePaths(outcome)).toContain("/protocolVersion");
  });

  it("rejects a requestId that is not a bounded ASCII identifier", () => {
    for (const bad of ["", "1leading-digit", "has space", "has/slash", "a".repeat(97)]) {
      const outcome = validateOperationInput("define", { ...defineInput, requestId: bad });
      expect(outcome.ok, `requestId ${JSON.stringify(bad)} should be rejected`).toBe(false);
    }
  });

  it("rejects a missing required field", () => {
    const { sessionId: _dropped, ...withoutSession } = defineInput;
    const outcome = validateOperationInput("define", withoutSession);
    expect(outcome.ok).toBe(false);
  });

  it("rejects a non-object body", () => {
    for (const bad of [null, 1, "define", [], true]) {
      expect(validateOperationInput("define", bad).ok).toBe(false);
    }
  });

  it("refuses a raw natural-language prompt in place of resolved IDs", () => {
    // R01: the native agent resolves intent; only approved record IDs cross the
    // wire, so the server never re-interprets free text.
    const withPrompt = {
      ...defineInput,
      args: { intent: { ...defineInput.args.intent, prompt: "just do the invoice thing" } },
    };
    expect(validateOperationInput("define", withPrompt).ok).toBe(false);
  });

  it("requires the caller to state the spec and intent revision it resolved against", () => {
    for (const field of ["expectedSpecRevision", "expectedIntentRevision"] as const) {
      const { [field]: _dropped, ...intent } = defineInput.args.intent;
      expect(
        validateOperationInput("define", { ...defineInput, args: { intent } }).ok,
        `${field} must be mandatory`,
      ).toBe(false);
    }
  });

  it("rejects duplicate IDs in a set-valued intent field", () => {
    const intent = { ...defineInput.args.intent, taskIds: ["TASK-1", "TASK-1"] };
    expect(validateOperationInput("define", { ...defineInput, args: { intent } }).ok).toBe(false);
  });
});

describe("operation result envelopes", () => {
  const context = {
    projectId: "p1",
    sessionId: "s1",
    specRevision: 4,
    intentRevision: 1,
    bundleHash: "c".repeat(64),
    mandatoryIds: ["TASK-1", "REQ-1"],
    includedIds: ["TASK-1", "REQ-1", "API-1"],
    deferredIds: [],
    blocked: false,
    reasons: [],
    renderedContext: "# TASK-1\nAcceptance: invoice total matches the approved API.",
    eventCursor: 12,
  };

  const success = {
    operation: "define",
    requestId: "req.abc-1",
    ok: true,
    revision: 4,
    data: { context, canStart: true, intentRevision: 1, leaseId: "lease.1", conflicts: [] },
    error: null,
  };

  const failure = {
    operation: "define",
    requestId: "req.abc-1",
    ok: false,
    revision: 0,
    data: {},
    error: {
      code: "AMBIGUOUS_INTENT",
      message: "two approved tasks match this prompt",
      retryable: false,
      details: ["TASK-1", "TASK-2"],
    },
  };

  it("accepts a success envelope whose context bundle is complete", () => {
    const outcome = validateOperationResult("define", success);
    expect(outcome, JSON.stringify(outcome)).toEqual({ ok: true });
  });

  it("accepts a structured failure envelope", () => {
    expect(validateOperationResult("define", failure)).toEqual({ ok: true });
  });

  it("rejects ok:true carrying an error", () => {
    expect(validateOperationResult("define", { ...success, error: failure.error }).ok).toBe(false);
  });

  it("rejects ok:false carrying business data", () => {
    expect(validateOperationResult("define", { ...failure, data: success.data }).ok).toBe(false);
  });

  it("rejects ok:false with a null error", () => {
    expect(validateOperationResult("define", { ...failure, error: null }).ok).toBe(false);
  });

  it("rejects an error code outside the enumerated set", () => {
    const bad = { ...failure, error: { ...failure.error, code: "TEAPOT" } };
    expect(validateOperationResult("define", bad).ok).toBe(false);
  });

  it("rejects an error without the retryable flag", () => {
    const { retryable: _dropped, ...error } = failure.error;
    expect(validateOperationResult("define", { ...failure, error }).ok).toBe(false);
  });

  it("rejects a missing or negative revision", () => {
    const { revision: _dropped, ...withoutRevision } = success;
    expect(validateOperationResult("define", withoutRevision).ok).toBe(false);
    expect(validateOperationResult("define", { ...success, revision: -1 }).ok).toBe(false);
    expect(validateOperationResult("define", { ...success, revision: 1.5 }).ok).toBe(false);
  });

  it("rejects an envelope whose operation does not match the route", () => {
    expect(validateOperationResult("context", success).ok).toBe(false);
    expect(validateOperationResult("define", { ...success, operation: "context" }).ok).toBe(false);
  });

  it("rejects a context bundle that dropped a mandatory field", () => {
    const { bundleHash: _dropped, ...partial } = context;
    const bad = { ...success, data: { ...success.data, context: partial } };
    expect(validateOperationResult("define", bad).ok).toBe(false);
  });

  it("rejects a context bundle carrying an undeclared field", () => {
    const bad = {
      ...success,
      data: { ...success.data, context: { ...context, taskIds: ["TASK-1"] } },
    };
    expect(validateOperationResult("define", bad).ok).toBe(false);
  });

  it("rejects a bundleHash that is not lowercase sha-256 hex", () => {
    for (const bad of ["C".repeat(64), "c".repeat(63), ""]) {
      const value = {
        ...success,
        data: { ...success.data, context: { ...context, bundleHash: bad } },
      };
      expect(validateOperationResult("define", value).ok).toBe(false);
    }
  });
});

describe("transport payloads", () => {
  const snapshot = {
    protocolVersion: "0.2.0",
    projectId: "p1",
    sessionId: "s1",
    epochId: "e1",
    baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
    sequence: 1,
    specRevision: 0,
    intentRevision: 0,
    manifestHash: "a".repeat(64),
    files: [
      { path: "src/a.ts", operation: "upsert", sha256: "b".repeat(64), size: 3, mode: "100644" },
    ],
  };

  it("accepts a complete snapshot manifest", () => {
    expect(validateSnapshot(snapshot)).toEqual({ ok: true });
  });

  it("rejects a snapshot sequence below one", () => {
    expect(validateSnapshot({ ...snapshot, sequence: 0 }).ok).toBe(false);
  });

  it("rejects an uppercase or short digest", () => {
    expect(validateSnapshot({ ...snapshot, manifestHash: "A".repeat(64) }).ok).toBe(false);
    expect(validateSnapshot({ ...snapshot, manifestHash: "a".repeat(63) }).ok).toBe(false);
  });

  it("rejects a file mode outside the permitted set", () => {
    const files = [{ ...snapshot.files[0], mode: "120000" }];
    expect(validateSnapshot({ ...snapshot, files }).ok).toBe(false);
  });

  it("accepts a delete entry with a null digest", () => {
    const files = [
      { path: "src/a.ts", operation: "delete", sha256: null, size: 0, mode: "100644" },
    ];
    expect(validateSnapshot({ ...snapshot, files })).toEqual({ ok: true });
  });

  it("accepts an event and rejects an unknown event type", () => {
    const event = {
      protocolVersion: "0.2.0",
      projectId: "p1",
      sequence: 1,
      type: "snapshot.accepted",
      subjectId: "s1",
      revision: 0,
      createdAt: "2026-09-06T10:00:00Z",
      summary: "snapshot 1 accepted",
    };
    expect(validateEvent(event)).toEqual({ ok: true });
    expect(validateEvent({ ...event, type: "snapshot.rejected" }).ok).toBe(false);
    expect(validateEvent({ ...event, createdAt: "yesterday" }).ok).toBe(false);
    expect(validateEvent({ ...event, sequence: 0 }).ok).toBe(false);
  });

  it("accepts a heartbeat and rejects a negative snapshot cursor", () => {
    const heartbeat = {
      projectId: "p1",
      sessionId: "s1",
      epochId: null,
      specRevision: 0,
      intentRevision: 0,
      lastSnapshotSequence: 0,
    };
    expect(validateHeartbeat(heartbeat)).toEqual({ ok: true });
    expect(validateHeartbeat({ ...heartbeat, lastSnapshotSequence: -1 }).ok).toBe(false);
  });
});

describe("agent report schema", () => {
  const report = {
    schemaVersion: "0.2.0",
    agent: "aditya",
    ticket: "FND-01",
    status: "READY_FOR_REVIEW",
    baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
    headCommit: "460da9252808ad564384b509b48eef2218b08c5c",
    branch: "agent/aditya/w0",
    summary: "bootstrap",
    changedPaths: ["package.json"],
    tests: [{ command: "pnpm build", exitCode: 0, result: "passed", evidence: "clean" }],
    blockers: [],
    contractRequests: [],
    remaining: [],
    memoryPath: "coordination/agents/aditya/MEMORY.md",
    sourceTransport: "local branch",
    nextAction: "await review",
  };

  it("accepts a complete report", () => {
    expect(validateAgentReport(report)).toEqual({ ok: true });
  });

  it("requires a real commit SHA and at least one test when READY_FOR_REVIEW", () => {
    expect(validateAgentReport({ ...report, headCommit: "HEAD" }).ok).toBe(false);
    expect(validateAgentReport({ ...report, tests: [] }).ok).toBe(false);
  });

  it("allows not_run with a null exit code for a missing prerequisite", () => {
    const tests = [
      { command: "pnpm test:integration", exitCode: null, result: "not_run", evidence: "no DB" },
    ];
    expect(validateAgentReport({ ...report, status: "BLOCKED", tests })).toEqual({ ok: true });
  });

  it("rejects an agent name outside the team", () => {
    expect(validateAgentReport({ ...report, agent: "coordinator" }).ok).toBe(false);
  });

  it("accepts every one of the six launch-v0.2.1 agent identities", () => {
    // The sixth agent, aditya-2, owns apps/runner. This branch predates that
    // launch revision, so the enum was widened to match it exactly.
    const identities = ["aditya", "aditya-2", "aditya-jee", "satyam", "priyanshu", "aayush"];
    for (const agent of identities) {
      expect(validateAgentReport({ ...report, agent }), agent).toEqual({ ok: true });
    }
    const enumerated = (
      protocolSchema.$defs.AgentReport as {
        properties: { agent: { enum: string[] } };
      }
    ).properties.agent.enum;
    expect(enumerated).toEqual(identities);
  });
});

describe("validateDef", () => {
  it("throws for a definition that does not exist rather than passing silently", () => {
    expect(() => validateDef("Result_not_an_operation", {})).toThrow(/no definition named/);
  });
});

describe("model-facing input shapes (CC-008)", () => {
  const node = {
    id: "ctr.email",
    kind: "contract",
    title: "Email",
    description: "Update email",
    sourceRefs: [],
    paths: [],
    tags: [],
    priority: "must",
    verification: "automated",
    details: { contractText: "", checkProfileId: "", acceptanceText: "" },
  };

  it("declares a draft record as the requirements schema's own node and edge", () => {
    expect(validateSchema(requirementNodeSchema, node)).toEqual({ ok: true });
    for (const bad of [
      { ...node, approved: true },
      { ...node, title: 5 },
      { ...node, description: undefined },
    ]) {
      expect(validateSchema(requirementNodeSchema, bad).ok).toBe(false);
    }
    const edge = {
      from: "ctr.email",
      type: "affects",
      to: "cmp.api",
      rationale: "r",
      sourceRefs: [],
    };
    expect(validateSchema(requirementEdgeSchema, edge)).toEqual({ ok: true });
    expect(validateSchema(requirementEdgeSchema, { ...edge, approved: true }).ok).toBe(false);
  });

  it("validates a tool schema strictly: unknown fields are refused, nothing is coerced", () => {
    const schema = {
      type: "object",
      properties: { query: { type: "string", maxLength: 3 } },
      required: ["query"],
      additionalProperties: false,
    };
    expect(validateSchema(schema, { query: "abc" })).toEqual({ ok: true });
    const outcomes = [
      { query: "abc", approved: true },
      { query: 5 },
      {},
      { query: "abcd" },
      "query",
    ].map((v) => validateSchema(schema, v));
    expect(outcomes.map((o) => o.ok)).toEqual([false, false, false, false, false]);
    const unknown = outcomes[0] as { issues: { keyword: string }[] };
    expect(unknown.issues.map((i) => i.keyword)).toContain("additionalProperties");
  });
});

const objects = (n: number) => Array.from({ length: n }, (_, a) => ({ a }));
const files = (n: number) => ({ files: objects(n) });
const nodes = (n: number) => ({ nodes: objects(n) });

describe("uniqueItems", () => {
  const list = { type: "array", items: { type: "object" }, uniqueItems: true };
  const issues = (value: unknown) => {
    const result = validateSchema(list, value);
    return result.ok ? [] : result.issues.map((i) => i.message);
  };

  it("compares items by value, whatever their key order, and names the last repeat", () => {
    expect(issues([{ a: 1, b: [2] }, { a: 1, b: [3] }, { a: "1" }, { a: 1 }, { a: null }])).toEqual(
      [],
    );
    expect(issues([{ a: 1, b: 2 }, { c: 0 }, { b: 2, a: 1 }, { c: -0 }, { b: 2, a: 1 }])).toEqual([
      "must NOT have duplicate items (items ## 2 and 4 are identical)",
    ]);
  });

  it("answers, not overflows, on an item nested past any stack", () => {
    const deep: unknown = JSON.parse(`{"a":${"[".repeat(200_000)}${"]".repeat(200_000)}}`);
    expect(issues([deep, {}])).toEqual([]);
  });

  // Every list a request can fill: distinct objects were compared pair by pair.
  it("takes time in proportion to the list", () => {
    expect(growth(files, validateSnapshot, 1000)).toBeLessThan(8);
    expect(growth(nodes, validateRequirementsGraph, 1000)).toBeLessThan(8);
  });
});
