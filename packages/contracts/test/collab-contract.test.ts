import { describe, expect, it } from "vitest";
import { validateDef, validateOperationInput, validateOperationResult } from "../src/index.js";

/**
 * M3 corrections to the shared collaboration contract (08-M3-INDEPENDENT-REVIEW findings 1 and 3).
 */

const defineWith = (summary: string) => ({
  protocolVersion: "0.2.0",
  requestId: "rq.contract",
  projectId: null,
  sessionId: null,
  args: {
    intent: {
      taskIds: ["task.api"],
      requirementIds: [],
      contractIds: [],
      plannedPaths: [],
      summary,
      expectedSpecRevision: 1,
      expectedIntentRevision: 0,
    },
  },
});

describe("Intent.summary matches its 2,000-character storage limit", () => {
  it("accepts 2,000 and refuses 2,001 characters, counted in code points like PostgreSQL", () => {
    expect(validateOperationInput("define", defineWith("a".repeat(2000)))).toEqual({ ok: true });
    expect(validateOperationInput("define", defineWith("a".repeat(2001))).ok).toBe(false);
    // One astral character is two UTF-16 units but one character.
    expect(validateOperationInput("define", defineWith("\u{1F600}".repeat(2000)))).toEqual({
      ok: true,
    });
    expect(validateOperationInput("define", defineWith("\u{1F600}".repeat(2001))).ok).toBe(false);
    expect(validateOperationInput("change", defineWith("a".repeat(2001))).ok).toBe(false);
  });
});

/** A project.join success envelope around `data`. */
const envelope = (data: unknown) => ({
  operation: "project.join",
  requestId: "rq.join",
  ok: true,
  revision: 3,
  data,
  error: null,
});

describe("project.join says when an answer is a replay and carries current state", () => {
  const binding = {
    projectId: "ws.room",
    sessionId: "pt.one",
    deviceId: "dev.one",
    worktreeId: null,
    leadMemberId: null,
    epochId: null,
    state: "ready",
    specRevision: 1,
    intentRevision: 0,
    setupState: "setup_required",
    configurationRevision: 0,
  };

  it("accepts a first answer and a labelled replay with a current block", () => {
    expect(
      validateOperationResult(
        "project.join",
        envelope({ binding, eventCursor: 1, replayed: false, current: null }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationResult(
        "project.join",
        envelope({
          binding,
          eventCursor: 1,
          replayed: true,
          current: {
            binding: { ...binding, state: "context_stale", specRevision: 2 },
            eventCursor: 4,
          },
        }),
      ),
    ).toEqual({ ok: true });
  });

  it("refuses a current block without its binding or cursor", () => {
    for (const current of [
      { binding },
      { eventCursor: 4 },
      { binding, eventCursor: 4, extra: 1 },
    ]) {
      expect(
        validateOperationResult(
          "project.join",
          envelope({ binding, eventCursor: 1, replayed: true, current }),
        ).ok,
      ).toBe(false);
    }
  });
});

/** M4 additions: room verification, presence, contribution, finish and the event-page cursors. */
const hex = (c: string) => c.repeat(64);

describe("M4 room verification contract", () => {
  const candidate = {
    attemptId: "att.0123456789abcdef0123456789abcdef",
    ordinal: 3,
    candidateDigest: hex("a"),
    currency: "current",
    status: "passed",
    specRevision: 1,
    epochId: "epoch.one",
    baseCommit: "b".repeat(40),
    checkProfileDigest: hex("c"),
    runnerImageDigest: `sha256:${hex("d")}`,
    included: [{ sessionId: "pt.one", sequence: 2, manifestHash: hex("e"), retained: false }],
    excluded: [{ sessionId: "pt.two", reason: "companion_absent" }],
    coverageLimited: true,
    checks: [{ checkId: "check.email", result: "passed", exitCode: 0, termination: null }],
    coveredAcceptanceIds: [],
    observedPassedAcceptanceIds: ["ac.email"],
    uncoveredAcceptanceIds: ["ac.email"],
    setupReason: null,
  };
  const verification = {
    state: "incomplete",
    reasons: [],
    required: ["pt.one", "pt.two"],
    candidate,
    failures: [
      {
        attemptId: "att.00000000000000000000000000000001",
        ordinal: 1,
        failedCheckIds: ["check.email"],
        cleared: false,
        clearedBy: null,
        reasons: ["EVIDENCE_LIMITED"],
      },
    ],
    history: [],
  };

  it("accepts a coverage-limited candidate and refuses unknown states, currencies and reasons", () => {
    expect(validateDef("RoomVerification", verification)).toEqual({ ok: true });
    // M4 correction: an effective intent resolved against an older spec is its own exclusion.
    expect(
      validateDef("RoomVerification", {
        ...verification,
        candidate: { ...candidate, excluded: [{ sessionId: "pt.two", reason: "stale_context" }] },
      }),
    ).toEqual({ ok: true });
    for (const broken of [
      { ...verification, state: "passed" },
      { ...verification, candidate: { ...candidate, currency: "green" } },
      {
        ...verification,
        candidate: { ...candidate, excluded: [{ sessionId: "pt.two", reason: "gone" }] },
      },
      { ...verification, candidate: { ...candidate, approved: true } },
    ]) {
      expect(validateDef("RoomVerification", broken).ok).toBe(false);
    }
  });

  it("carries finish's retained contribution with a labelled replay", () => {
    const binding = {
      projectId: "ws.room",
      sessionId: "pt.one",
      deviceId: "dev.one",
      worktreeId: null,
      leadMemberId: null,
      epochId: "epoch.one",
      state: "agent_done",
      specRevision: 1,
      intentRevision: 1,
      setupState: "ready",
      configurationRevision: 1,
    };
    const data = {
      binding,
      eventCursor: 9,
      retained: { sequence: 4, manifestHash: hex("f"), candidateId: candidate.attemptId },
      replayed: true,
      current: { binding, eventCursor: 12 },
    };
    expect(
      validateOperationResult("finish", {
        operation: "finish",
        requestId: "rq.finish",
        ok: true,
        revision: 5,
        data,
        error: null,
      }),
    ).toEqual({ ok: true });
    expect(
      validateDef("Data_finish", { ...data, retained: { ...data.retained, sequence: 0 } }).ok,
    ).toBe(false);
  });

  it("accepts collaboration event types and the page cursors", () => {
    const event = {
      protocolVersion: "0.2.0",
      projectId: "ws.room",
      sequence: 4,
      type: "contribution.retained",
      subjectId: "pt.one",
      revision: 2,
      createdAt: "2026-09-18T00:00:00.000Z",
      summary: "A contribution was retained",
    };
    const page = {
      items: [event],
      nextCursor: 4,
      resetRequired: false,
      afterSeq: 3,
      headSequence: 6,
      hasMore: true,
    };
    expect(validateDef("EventPage", page)).toEqual({ ok: true });
    expect(validateDef("Event", { ...event, type: "agent.running" }).ok).toBe(false);
  });
});

/** M5: session delivery, output reports, acknowledgements. */
describe("M5 session delivery contract", () => {
  const vector = { memberGeneration: 1, contextRevision: 4, specRevision: 1, roomRevision: 7 };
  const delivery = {
    binding: {
      pilotProjectId: "00000000-0000-4000-8000-000000000001",
      deviceId: "dev.one",
      memberId: "mem.one",
      participantId: "pt.one",
      participantGeneration: 1,
      roomId: "ws.room",
    },
    vector,
    bundleHash: hex("a"),
    stable: {
      renderedContext: "# context",
      sections: {
        pilot: { bundleHash: hex("b"), contextRevision: 4, taskRole: "backend", itemCount: 2 },
        task: { bundleHash: hex("c"), specRevision: 1, intentRevision: 2 },
        room: { roomRevision: 7, stateHash: hex("d") },
      },
    },
    page: {
      afterSeq: 3,
      nextCursor: 5,
      headSequence: 9,
      hasMore: true,
      resync: false,
      pageDigest: hex("e"),
      items: [
        {
          sequence: 5,
          type: "claim.contested",
          subjectId: "cl.one",
          summary: "A request conflicted with your claim",
          createdAt: "2026-09-18T00:00:00.000Z",
          addressed: true,
        },
      ],
    },
  };

  it("accepts a delivery with a pilot-only binding and refuses a page over 20 items", () => {
    expect(validateDef("SessionDelivery", delivery)).toEqual({ ok: true });
    const pilotOnly = {
      ...delivery,
      binding: {
        ...delivery.binding,
        participantId: null,
        participantGeneration: null,
        roomId: null,
      },
      stable: {
        ...delivery.stable,
        sections: { ...delivery.stable.sections, task: null, room: null },
      },
    };
    expect(validateDef("SessionDelivery", pilotOnly)).toEqual({ ok: true });
    const tooMany = {
      ...delivery,
      page: { ...delivery.page, items: Array.from({ length: 21 }, () => delivery.page.items[0]) },
    };
    expect(validateDef("SessionDelivery", tooMany).ok).toBe(false);
    expect(validateDef("SessionDelivery", { ...delivery, approved: true }).ok).toBe(false);
  });

  it("carries the output ordering key and refuses an unknown kind", () => {
    const report = {
      sessionKey: "0123456789abcdef0123456789abcdef",
      gen: 1,
      vector,
      bundleHash: hex("a"),
      fence: 3,
      cursor: 5,
      kind: "full",
      reason: null,
    };
    expect(validateDef("SessionOutputReport", report)).toEqual({ ok: true });
    expect(
      validateDef("SessionOutputReport", { ...report, kind: "reset", reason: "regressed" }),
    ).toEqual({ ok: true });
    expect(validateDef("SessionOutputReport", { ...report, kind: "consumed" }).ok).toBe(false);
    expect(validateDef("SessionOutputReport", { ...report, fence: 0 }).ok).toBe(false);
  });

  it("stores an acknowledgement as its own fact and lets context name a session key", () => {
    expect(
      validateDef("AckRecord", {
        sessionKey: null,
        throughSeq: 5,
        bundleHash: null,
        messageIds: [],
      }),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput("context", {
        protocolVersion: "0.2.0",
        requestId: "rq.ctx",
        projectId: null,
        sessionId: null,
        args: { knownBundleHash: null, sessionKey: "0123456789abcdef0123456789abcdef" },
      }),
    ).toEqual({ ok: true });
    expect(
      validateDef("Event", {
        protocolVersion: "0.2.0",
        projectId: "ws.room",
        sequence: 1,
        type: "message.posted",
        subjectId: "msg.one",
        revision: 1,
        createdAt: "2026-09-18T00:00:00.000Z",
        summary: "A message was posted to you",
      }),
    ).toEqual({ ok: true });
  });
});

describe("M5 delivery facts in status stay labelled as what they are", () => {
  const facts = {
    transport: {
      throughSeq: 9,
      recordedAt: "2026-09-18T00:00:00.000Z",
      meaning:
        "the companion on this machine holds events through throughSeq; no session was shown them by this",
    },
    sessions: [
      {
        sessionKey: "0123456789abcdef0123456789abcdef",
        gen: 2,
        fence: 5,
        kind: "reset",
        cursor: 9,
        vector: { memberGeneration: 1, contextRevision: 4, specRevision: 1, roomRevision: 8 },
        recordedAt: "2026-09-18T00:00:00.000Z",
        lastReset: { gen: 2, reason: "vector regressed", recordedAt: "2026-09-18T00:00:00.000Z" },
      },
    ],
    acks: [{ sessionKey: null, throughSeq: 9, recordedAt: "2026-09-18T00:00:00.000Z" }],
    meaning: {
      sessions:
        "the connector wrote this context to that native session; not proof the model read it",
      acks: "the agent asserted it saw these updates; not understanding or compliance",
    },
  };
  it("accepts separate transport, session output and acknowledgement facts", () => {
    expect(validateDef("DeliveryFacts", facts)).toEqual({ ok: true });
    expect(
      validateDef("DeliveryFacts", {
        ...facts,
        sessions: [{ ...facts.sessions[0], kind: "consumed" }],
      }).ok,
    ).toBe(false);
  });
});

/** Data_status validation issues as "path keyword" strings. */
const statusIssues = (value: unknown) => {
  const checked = validateDef("Data_status", value);
  return checked.ok ? [] : checked.issues.map((i) => `${i.path} ${i.keyword}`);
};

/** An M6 operation envelope with the given args. */
const m6Envelope = (args: Record<string, unknown>) => ({
  protocolVersion: "0.2.0",
  requestId: "rq.m6-1",
  projectId: null,
  sessionId: null,
  args,
});

describe("M6 messages, plan steps and acknowledgements", () => {
  const message = {
    messageId: "msg.1",
    from: "pt.1",
    to: { kind: "participant", participantId: "pt.2" },
    kind: "question",
    body: "Does ctr.account keep the email field?",
    refs: { contractIds: ["ctr.account"] },
    inReplyTo: null,
    state: "open",
    revision: 1,
    seq: 12,
    createdAt: "2026-09-19T00:00:00.000Z",
    resolvedBy: null,
    resolvedAt: null,
  };
  const step = {
    stepId: "ps.1",
    owner: "pt.1",
    title: "Add the email field",
    taskIds: ["task.api"],
    claimIds: [],
    state: "doing",
    ordinal: 1,
    revision: 2,
    updatedAt: "2026-09-19T00:00:00.000Z",
  };

  it("accepts a send and a resolve and bounds the body at 2,000 characters", () => {
    expect(
      validateOperationInput(
        "message",
        m6Envelope({ action: "send", to: message.to, kind: "question", body: "a".repeat(2000) }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput(
        "message",
        m6Envelope({ action: "send", to: message.to, kind: "question", body: "a".repeat(2001) }),
      ).ok,
    ).toBe(false);
    expect(
      validateOperationInput(
        "message",
        m6Envelope({ action: "resolve", messageId: "msg.1", expectedRevision: 1 }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput("message", m6Envelope({ action: "approve", messageId: "msg.1" })).ok,
    ).toBe(false);
    expect(
      validateOperationInput(
        "message",
        m6Envelope({ action: "send", to: { kind: "everyone" }, kind: "info", body: "x" }),
      ).ok,
    ).toBe(false);
    expect(
      validateOperationInput(
        "message",
        m6Envelope({ action: "send", to: message.to, kind: "info", body: "x", approved: true }),
      ).ok,
    ).toBe(false);
  });

  it("carries a message as labelled data with a labelled replay", () => {
    const data = { message, eventSeq: 12, notice: "teammate data", replayed: false, current: null };
    expect(validateDef("Data_message", data)).toEqual({ ok: true });
    expect(
      validateDef("Data_message", { ...data, replayed: true, current: { message: null } }),
    ).toEqual({ ok: true });
    expect(validateDef("Message", { ...message, state: "approved" }).ok).toBe(false);
    expect(
      validateDef("Data_messages", {
        messages: [message],
        nextAfter: 12,
        hasMore: false,
        notice: "n",
      }),
    ).toEqual({ ok: true });
  });

  it("accepts owner plan steps, the STALE_OWNER error and plan and message events", () => {
    expect(
      validateOperationInput(
        "plan",
        m6Envelope({ action: "upsert", title: "Add the email field" }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput(
        "plan",
        m6Envelope({ action: "set_state", stepId: "ps.1", state: "doing", expectedRevision: 1 }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput(
        "plan",
        m6Envelope({
          action: "set_state",
          stepId: "ps.1",
          state: "cancelled",
          expectedRevision: 1,
        }),
      ).ok,
    ).toBe(false);
    expect(validateDef("PlanStep", step)).toEqual({ ok: true });
    expect(
      validateDef("Data_plan", {
        step,
        eventSeq: 3,
        notice: "teammate data",
        replayed: false,
        current: null,
      }),
    ).toEqual({ ok: true });
    // The label is part of the contract: a plan answer without it is refused (M6 correction).
    expect(validateDef("Data_plan", { step, eventSeq: 3, replayed: false, current: null }).ok).toBe(
      false,
    );
    expect(
      validateDef("Error", {
        code: "STALE_OWNER",
        message: "only the owner changes a plan step",
        retryable: false,
        details: [],
      }),
    ).toEqual({ ok: true });
    for (const type of ["message.posted", "message.resolved", "plan.updated"]) {
      expect(
        validateDef("Event", {
          protocolVersion: "0.2.0",
          projectId: "ws.1",
          sequence: 4,
          type,
          subjectId: "msg.1",
          revision: 2,
          createdAt: "2026-09-19T00:00:00.000Z",
          summary: "a change notice",
        }),
      ).toEqual({ ok: true });
    }
  });

  it("lets status carry the teammate-data label for plan titles", () => {
    const base = {
      binding: null,
      taskIds: [],
      candidate: null,
      findings: [],
      participants: [],
      coverage: { covered: [], uncovered: [] },
      eventCursor: 0,
    };
    // Adding the label introduces no issue of its own (the old schema refused it as additional).
    expect(statusIssues({ ...base, notice: "Plan step titles are task-scoped data." })).toEqual(
      statusIssues(base),
    );
  });

  it("keeps an acknowledgement and message facts separate in status", () => {
    expect(
      validateOperationInput(
        "ack",
        m6Envelope({ sessionKey: null, throughSeq: 4, bundleHash: null, messageIds: ["msg.1"] }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateOperationInput("ack", m6Envelope({ messageIds: ["msg.1"], resolve: true })).ok,
    ).toBe(false);
    expect(
      validateDef("Data_ack", {
        ackId: "ack.1",
        recordedAt: "2026-09-19T00:00:00.000Z",
        meaning: "an assertion; resolves nothing",
        replayed: false,
      }),
    ).toEqual({ ok: true });
    expect(
      validateDef("MessagesSummary", {
        openAddressedToYou: 1,
        openSentByYou: 0,
        resolutions: [
          { messageId: "msg.1", resolvedBy: "pt.2", resolvedAt: "2026-09-19T00:00:00.000Z" },
        ],
        meaning: "a resolution is a domain transition, not an acknowledgement",
      }),
    ).toEqual({ ok: true });
  });
});
