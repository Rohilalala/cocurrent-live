import { describe, expect, it } from "vitest";
import { COLLAB_MAX_ATTEMPTS, callOperation } from "../src/collab-client.js";
import { PilotRefusal } from "../src/pilot-client.js";

/**
 * The collaboration client's request-id retry rules, offline (a fake fetch; no server, no network).
 * A retry reuses the SAME request id so the server's ledger can answer it; only a missing answer is
 * retried; every answer is checked against the registry Result schema before anything reads it.
 */

const ORIGIN = "http://127.0.0.1:4319";

function statusEnvelope(requestId: string): unknown {
  return {
    operation: "status",
    requestId,
    ok: false,
    revision: 0,
    data: {},
    error: { code: "NOT_FOUND", message: "no such participant", retryable: false, details: [] },
  };
}

function fakeFetch(plan: ("unreachable" | "answer" | "malformed")[]) {
  const bodies: { requestId: string }[] = [];
  const impl = (async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { requestId: string };
    bodies.push(body);
    const step = plan[bodies.length - 1] ?? "answer";
    if (step === "unreachable") throw new TypeError("fetch failed");
    const payload =
      step === "malformed"
        ? {
            operation: "status",
            requestId: body.requestId,
            ok: true,
            revision: 0,
            data: {},
            error: null,
          }
        : statusEnvelope(body.requestId);
    return new Response(JSON.stringify(payload), { status: step === "malformed" ? 200 : 404 });
  }) as unknown as typeof fetch;
  return { impl, bodies };
}

describe("collab client request-id retries", () => {
  it("retries a request that got no answer with the same request id", async () => {
    const { impl, bodies } = fakeFetch(["unreachable", "unreachable", "answer"]);
    const envelope = await callOperation(
      { origin: ORIGIN, credential: "c", fetchImpl: impl },
      "status",
      {},
    );
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("NOT_FOUND");
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((b) => b.requestId)).size).toBe(1);
  });

  it("never retries an answer, and gives up after the bounded attempts", async () => {
    const answered = fakeFetch(["answer"]);
    await callOperation(
      { origin: ORIGIN, credential: "c", fetchImpl: answered.impl },
      "status",
      {},
    );
    expect(answered.bodies).toHaveLength(1);

    const down = fakeFetch(Array.from({ length: 10 }, () => "unreachable" as const));
    await expect(
      callOperation({ origin: ORIGIN, credential: "c", fetchImpl: down.impl }, "status", {}),
    ).rejects.toMatchObject({ code: "UNREACHABLE" });
    expect(down.bodies).toHaveLength(COLLAB_MAX_ATTEMPTS);
  });

  it("refuses an answer that does not satisfy the Result schema", async () => {
    const { impl } = fakeFetch(["malformed"]);
    await expect(
      callOperation({ origin: ORIGIN, credential: "c", fetchImpl: impl }, "status", {}),
    ).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
  });

  it("refuses an invalid request, including injected authority fields, before sending anything", async () => {
    const { impl, bodies } = fakeFetch([]);
    const intent = {
      taskIds: ["task.api"],
      requirementIds: [],
      contractIds: [],
      plannedPaths: [],
      summary: "work",
      expectedSpecRevision: 1,
      expectedIntentRevision: 0,
    };
    for (const args of [{ intent: { ...intent, approved: true } }, { intent, role: "lead" }]) {
      await expect(
        callOperation({ origin: ORIGIN, credential: "c", fetchImpl: impl }, "define", args),
      ).rejects.toBeInstanceOf(PilotRefusal);
    }
    await expect(
      callOperation({ origin: ORIGIN, credential: "c", fetchImpl: impl }, "spec.approve", {}),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    expect(bodies).toHaveLength(0);
  });
});
