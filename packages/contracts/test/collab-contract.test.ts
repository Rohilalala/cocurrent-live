import { describe, expect, it } from "vitest";
import { validateOperationInput, validateOperationResult } from "../src/index.js";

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
